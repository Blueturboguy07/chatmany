// TikTok routes of the hosted Worker (contract section 3). Reached only through the /hosted/*
// control plane (routes/hosted.ts), which has already checked INFRA_ADMIN_TOKEN and loaded the
// tenant row.
//
//   GET    /hosted/tenants/{id}/tiktok/authorize-url   consent URL; the PKCE verifier stays here
//   POST   /hosted/tenants/{id}/tiktok/oauth           code -> tokens (encrypted) + profile
//   DELETE /hosted/tenants/{id}/tiktok                 revoke (best effort) + erase TikTok rows
//   and, under /api, tiktok/status, tiktok/media and the platform=tiktok side of campaigns,
//   dashboard and contacts (hostedApi.ts sends those here).
//
// The TikTok access token goes from TikTok's token endpoint straight into this tenant's encrypted
// column; publik never sees it. No token, code, state or verifier is ever logged.

import { McpTikTokClient, TikTokCallError } from "../api/tiktokMcp";
import type { TikTokVideo } from "../api/tiktokMcp";
import {
  DEFAULT_REFRESH_SECONDS,
  TikTokOAuthError,
  buildTikTokAuthorizeUrl,
  exchangeTikTokCode,
  makePkce,
  revokeTikTokToken,
  sha256Hex,
} from "../auth/tiktokOauth";
import { validateTikTokCampaign } from "../config";
import { TenantDb, now } from "../tenant/db";
import type { TenantRow } from "../tenant/registry";
import {
  TikTokDb,
  openTikTokSecret,
  openTikTokTokens,
  sealTikTokSecret,
  tenantHoldingTikTokAccount,
} from "../tenant/tiktokDb";
import type { TikTokAccountRow } from "../tenant/tiktokDb";
import { CREDIT_REASON, RECONNECT_REASON } from "../tenant/tiktokRunner";
import type { HostedEnv } from "../types";
import { json } from "./http";

/** publik's state is 80 characters; anything from 16 to this is accepted. */
const STATE_MAX = 512;
/** Newest videos the picker shows, and the pages that takes (20 per page). */
const MEDIA_MAX = 150;
const MEDIA_PAGES = 8;
/** Spacing between video pages: TikTok allows 6 calls per second per tool. */
const MEDIA_PAGE_SPACING_MS = 200;
/** The Worker asks the object to refresh when the access token has less than this left. */
const LIVE_TOKEN_MARGIN_SECONDS = 5 * 60;

function fail(status: number, error: string, message: string): Response {
  return json({ error, message }, status);
}

function isHttpsUrl(v: string): boolean {
  try {
    return new URL(v).protocol === "https:";
  } catch {
    return false;
  }
}

async function safeJson(req: Request): Promise<Record<string, unknown>> {
  try {
    const v = (await req.json()) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const NOT_CONFIGURED = (): Response => fail(503, "tiktok_not_configured", "The TikTok connection is not set up yet.");

// ---------------------------------------------------------------- control plane

/** GET /hosted/tenants/{id}/tiktok/authorize-url?redirect_uri=&state= */
export async function tiktokAuthorizeUrl(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const clientId = env.TIKTOK_CLIENT_ID;
  if (!clientId) return NOT_CONFIGURED();
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!isHttpsUrl(redirectUri)) return fail(400, "bad_redirect_uri", "redirect_uri must be an https URL.");
  if (state.length < 16 || state.length > STATE_MAX) return fail(400, "bad_state", `state must be 16 to ${STATE_MAX} characters.`);
  const { verifier, challenge } = await makePkce();
  // The verifier stays here, encrypted, for 15 minutes, bound to (tenant, SHA-256 of the state).
  await new TikTokDb(env.DB, tenant.tenant_id).putOAuthState(
    await sha256Hex(state),
    await sealTikTokSecret(env, tenant.tenant_id, "pkce", verifier),
    redirectUri,
  );
  return json({ url: buildTikTokAuthorizeUrl({ clientId, redirectUri, state, challenge }) });
}

/**
 * POST /hosted/tenants/{id}/tiktok/oauth {code, redirect_uri, state}. `connected: true` only when
 * the tenant now holds a usable TikTok account, so the caller knows to start its poll.
 */
export async function tiktokOAuth(env: HostedEnv, tenant: TenantRow, req: Request): Promise<{ response: Response; connected: boolean }> {
  const no = (response: Response) => ({ response, connected: false });
  const clientId = env.TIKTOK_CLIENT_ID;
  if (!clientId) return no(NOT_CONFIGURED());

  const body = await safeJson(req);
  const code = typeof body.code === "string" ? body.code.trim() : "";
  const state = typeof body.state === "string" ? body.state : "";
  if (!code) return no(fail(400, "missing_code", "The authorization code is missing."));
  const expired = () => no(fail(400, "state_expired", "That sign-in expired or was already used. Please connect again."));
  if (state.length < 16 || state.length > STATE_MAX) return expired();

  const ttdb = new TikTokDb(env.DB, tenant.tenant_id);
  // Single use: the row is gone after this, whatever happens next.
  const taken = await ttdb.takeOAuthState(await sha256Hex(state));
  if (!taken) return expired();
  let verifier: string;
  try {
    verifier = await openTikTokSecret(env, tenant.tenant_id, "pkce", taken.verifier_enc);
  } catch {
    return expired();
  }
  // TikTok wants the redirect_uri of the authorize step; that is the one kept with the state.
  const redirectUri = taken.redirect_uri;
  if (typeof body.redirect_uri === "string" && body.redirect_uri && body.redirect_uri !== redirectUri) {
    console.warn(`[chatmany] ${tenant.tenant_id}: TikTok oauth redirect_uri differs from the authorize step; using the stored one`);
  }

  let tokens;
  try {
    tokens = await exchangeTikTokCode({ clientId, code, verifier, redirectUri });
  } catch (e) {
    return no(exchangeFailure(e));
  }
  if (!tokens.refreshToken) {
    console.warn(`[chatmany] ${tenant.tenant_id}: TikTok token answer had no refresh token`);
    return no(fail(502, "tiktok_exchange_failed", "TikTok did not complete the connection. Please try again."));
  }

  let profile;
  try {
    profile = await new McpTikTokClient(tokens.accessToken).getProfile();
  } catch (e) {
    if (e instanceof TikTokCallError && e.detail.notSupported) {
      return no(fail(400, "tiktok_account_not_supported", "TikTok does not let this account connect."));
    }
    console.warn(`[chatmany] ${tenant.tenant_id}: TikTok profile read failed (${e instanceof Error ? e.message.slice(0, 200) : "error"})`);
    return no(fail(502, "tiktok_exchange_failed", "TikTok did not complete the connection. Please try again."));
  }
  const accountKey = profile.accountKey;
  if (!accountKey) return no(fail(502, "tiktok_exchange_failed", "TikTok did not name the account. Please try again."));

  // One tenant per TikTok account. The new tokens are dropped, not revoked: revoking could end the
  // grant the other tenant still uses (same client, same TikTok user).
  const elsewhere = () =>
    no(fail(409, "account_connected_elsewhere", "This TikTok account is already connected to another publik account."));
  const holder = await tenantHoldingTikTokAccount(env.DB, accountKey);
  if (holder && holder !== tenant.tenant_id) return elsewhere();

  const t = now();
  try {
    await ttdb.saveAccount({
      tiktok_user_id: accountKey,
      username: profile.username,
      display_name: profile.displayName,
      is_business_account: profile.isBusinessAccount,
      access_token_enc: await sealTikTokSecret(env, tenant.tenant_id, "access", tokens.accessToken),
      refresh_token_enc: await sealTikTokSecret(env, tenant.tenant_id, "refresh", tokens.refreshToken),
      access_expires_at: t + tokens.expiresIn,
      refresh_expires_at: t + (tokens.refreshExpiresIn ?? DEFAULT_REFRESH_SECONDS),
      scope: tokens.scope,
    });
  } catch (e) {
    // Two tenants connecting one account at the same moment: the unique index decides.
    if (/unique/i.test(e instanceof Error ? e.message : String(e))) return elsewhere();
    throw e;
  }
  const account = await ttdb.getAccount();
  if (!account) return no(fail(502, "tiktok_exchange_failed", "TikTok did not complete the connection. Please try again."));
  return { response: json({ ok: true, tiktok: statusObject(account, tenant, profile.avatarUrl) }), connected: true };
}

function exchangeFailure(e: unknown): Response {
  const kind = e instanceof TikTokOAuthError ? e.kind : "unavailable";
  if (kind === "not_supported") return fail(400, "tiktok_account_not_supported", "TikTok does not let this account connect.");
  if (kind === "invalid_grant" || kind === "rejected") {
    return fail(400, "code_rejected", "TikTok did not accept the sign-in. Please connect again.");
  }
  console.warn(`[chatmany] TikTok code exchange failed (${e instanceof Error ? e.message.slice(0, 200) : "error"})`);
  return fail(502, "tiktok_exchange_failed", "TikTok did not complete the connection. Please try again.");
}

/** Revoke this tenant's TikTok tokens at TikTok. Best effort: never throws. */
export async function revokeTikTok(env: HostedEnv, account: TikTokAccountRow): Promise<void> {
  const clientId = env.TIKTOK_CLIENT_ID;
  if (!clientId) return;
  try {
    const tokens = await openTikTokTokens(env, account);
    if (!tokens) return;
    await revokeTikTokToken({ clientId, token: tokens.refreshToken, hint: "refresh_token" });
    await revokeTikTokToken({ clientId, token: tokens.accessToken, hint: "access_token" });
  } catch (e) {
    console.warn(`[chatmany] ${account.tenant_id}: TikTok revoke failed (${e instanceof Error ? e.message.slice(0, 200) : "error"})`);
  }
}

/**
 * Revoke (best effort) and erase every TikTok row of a tenant: account, automations, people,
 * events, handled comments, PKCE rows, tt: claims. True when an account existed.
 */
export async function eraseTikTok(env: HostedEnv, tenantId: string): Promise<boolean> {
  const ttdb = new TikTokDb(env.DB, tenantId);
  const account = await ttdb.getAccount();
  if (account) await revokeTikTok(env, account);
  await ttdb.eraseAll();
  return account !== null;
}

// ---------------------------------------------------------------- tenant API

/** True when `campaignId` is one of this tenant's TikTok automations. False if 0008 is missing. */
export async function isTikTokCampaign(env: HostedEnv, tenantId: string, campaignId: string | null): Promise<boolean> {
  if (!campaignId) return false;
  try {
    return await new TikTokDb(env.DB, tenantId).hasCampaign(campaignId);
  } catch {
    return false;
  }
}

/** The TikTok side of a request: `platform=tiktok`, or no platform and a TikTok campaign_id. */
export async function wantsTikTok(env: HostedEnv, tenantId: string, url: URL): Promise<boolean> {
  const platform = url.searchParams.get("platform");
  if (platform === "tiktok") return true;
  if (platform) return false;
  return await isTikTokCampaign(env, tenantId, url.searchParams.get("campaign_id"));
}

function statusObject(account: TikTokAccountRow, tenant: TenantRow, avatarUrl: string | null): Record<string, unknown> {
  const t = now();
  let status: "active" | "needs_reconnect" | "paused_credit" = "active";
  let reason: string | null = null;
  if (account.status === "needs_reconnect" || account.refresh_expires_at <= t) {
    status = "needs_reconnect";
    reason = account.paused_reason ?? RECONNECT_REASON;
  } else if (account.status === "paused_credit" || tenant.status === "paused_credit") {
    status = "paused_credit";
    reason = account.paused_reason ?? tenant.paused_reason ?? CREDIT_REASON;
  }
  return {
    connected: true,
    username: account.username,
    display_name: account.display_name,
    avatar_url: avatarUrl,
    is_business_account: account.is_business_account === null ? null : account.is_business_account === 1,
    expires_at: account.refresh_expires_at,
    status,
    paused_reason: reason,
  };
}

/** Ask this tenant's object (the only place a TikTok token is refreshed). */
async function askTenantObject(env: HostedEnv, tenantId: string, path: string): Promise<void> {
  const stub = env.TENANT.get(env.TENANT.idFromName(tenantId));
  await stub.fetch(
    new Request(`https://tenant.internal${path}?tenant=${encodeURIComponent(tenantId)}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    }),
  );
}

type LiveToken = { token: string; account: TikTokAccountRow } | "none" | "needs_reconnect" | "unavailable";

/** A usable access token for a Worker route, refreshed by the object when it is about to lapse. */
async function liveToken(env: HostedEnv, tenantId: string): Promise<LiveToken> {
  const ttdb = new TikTokDb(env.DB, tenantId);
  let account = await ttdb.getAccount();
  if (!account) return "none";
  const t = now();
  if (account.status === "needs_reconnect" || account.refresh_expires_at <= t) return "needs_reconnect";
  if (account.access_expires_at - t < LIVE_TOKEN_MARGIN_SECONDS) {
    await askTenantObject(env, tenantId, "/tiktok/refresh").catch(() => undefined);
    account = await ttdb.getAccount();
    if (!account) return "none";
    if (account.status === "needs_reconnect") return "needs_reconnect";
  }
  const tokens = await openTikTokTokens(env, account);
  if (!tokens || tokens.accessExpiresAt <= now()) return "unavailable";
  return { token: tokens.accessToken, account };
}

/** GET /api/tiktok/status. The avatar is read live (signed, short-lived) and never stored. */
export async function tiktokStatusResponse(env: HostedEnv, tenant: TenantRow): Promise<Response> {
  const account = await new TikTokDb(env.DB, tenant.tenant_id).getAccount();
  if (!account) return json({ connected: false });
  let avatar: string | null = null;
  const live = await liveToken(env, tenant.tenant_id).catch(() => "unavailable" as const);
  if (typeof live === "object") {
    try {
      avatar = (await new McpTikTokClient(live.token, { timeoutMs: 8_000 }).getProfile()).avatarUrl;
    } catch {
      // a connected account must not look disconnected because the picture did not load
    }
  }
  const fresh = typeof live === "object" ? live.account : account;
  return json(statusObject(fresh, tenant, avatar));
}

/** GET /api/tiktok/media: the newest 150 videos, in the field names of Instagram's /media. */
export async function tiktokMediaResponse(env: HostedEnv, tenant: TenantRow): Promise<Response> {
  const live = await liveToken(env, tenant.tenant_id);
  if (live === "none") return json({ error: "not connected" }, 400);
  if (live === "needs_reconnect") return json({ error: RECONNECT_REASON }, 502);
  if (live === "unavailable") return json({ error: "TikTok did not answer. Please try again." }, 502);
  const client = new McpTikTokClient(live.token);
  const videos: TikTokVideo[] = [];
  let cursor: string | number | null = null;
  for (let page = 0; page < MEDIA_PAGES && videos.length < MEDIA_MAX; page++) {
    if (page > 0) await new Promise((r) => setTimeout(r, MEDIA_PAGE_SPACING_MS));
    try {
      const res = await client.listVideos(cursor);
      videos.push(...res.items);
      if (!res.hasMore || res.cursor === null) break;
      cursor = res.cursor;
    } catch (e) {
      // The first page failing is an error; a later one leaves the list shorter.
      if (page === 0) return json({ error: e instanceof Error ? e.message : String(e) }, 502);
      break;
    }
  }
  const seen = new Set<string>();
  const media = videos
    .filter((v) => (seen.has(v.id) ? false : (seen.add(v.id), true)))
    .slice(0, MEDIA_MAX)
    .map((v) => ({
      id: v.id,
      caption: v.caption,
      media_type: "VIDEO",
      media_url: null,
      thumbnail_url: v.thumbnailUrl,
      permalink: v.permalink,
      ...(v.likeCount !== undefined ? { like_count: v.likeCount } : {}),
      ...(v.commentCount !== undefined ? { comments_count: v.commentCount } : {}),
    }));
  return json({ media });
}

/** GET /api/campaigns?platform=tiktok[&archived=1] */
export async function tiktokCampaignList(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const archived = url.searchParams.get("archived") === "1";
  const items = await new TikTokDb(env.DB, tenant.tenant_id).getAllCampaigns({ archived });
  return json({
    campaigns: items.map((i) => ({ ...i.campaign, active: i.active, archived: i.archived, updated_at: i.updated_at })),
  });
}

/** POST /api/campaigns with `campaign.platform === "tiktok"`. */
export async function saveTikTokCampaign(env: HostedEnv, tenant: TenantRow, raw: unknown, active: unknown): Promise<Response> {
  const ttdb = new TikTokDb(env.DB, tenant.tenant_id);
  if (!(await ttdb.getAccount())) return json({ error: "not connected" }, 400);
  let campaign;
  try {
    campaign = validateTikTokCampaign(raw);
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 400);
  }
  // One id, one platform: a TikTok automation never overwrites an Instagram one.
  if (await new TenantDb(env.DB, tenant.tenant_id).hasCampaign(campaign.campaign_id)) {
    return json({ error: "campaign_id is already used by an Instagram automation" }, 400);
  }
  // A new automation answers comments from now on; an edit keeps its start time (as Instagram).
  if (!campaign.since) {
    const existing = await ttdb.getCampaign(campaign.campaign_id);
    campaign.since = existing?.since ?? now();
  }
  await ttdb.upsertCampaign(campaign, typeof active === "boolean" ? active : true);
  return json({ ok: true, campaign_id: campaign.campaign_id });
}

/** POST /api/campaigns/status|archive|delete for a TikTok automation. */
export async function tiktokCampaignAction(env: HostedEnv, tenant: TenantRow, action: "status" | "archive" | "delete", body: Record<string, unknown>): Promise<Response> {
  const ttdb = new TikTokDb(env.DB, tenant.tenant_id);
  const id = String(body.campaign_id);
  if (action === "status") await ttdb.setCampaignActive(id, Boolean(body.active));
  else if (action === "archive") await ttdb.setCampaignArchived(id, Boolean(body.archived));
  else await ttdb.deleteCampaign(id);
  return json({ ok: true });
}

/** GET /api/dashboard for TikTok: comments = matched comments, sends = replies posted. */
export async function tiktokDashboard(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const campaignId = url.searchParams.get("campaign_id") || null;
  const days = Math.max(1, Math.min(365, Number(url.searchParams.get("days")) || 30));
  const counts = await new TikTokDb(env.DB, tenant.tenant_id).eventCountsByType(campaignId, now() - days * 86400);
  const comments = counts.comment_matched;
  const sends = counts.reply_posted;
  return json({
    campaign_id: campaignId,
    days,
    cards: { comments, sends, clicks: 0, ctr: 0, follows: 0, emails: 0, delivered: 0 },
    funnel: [
      { label: "Commented", value: comments, pct: 100 },
      { label: "Replied", value: sends, pct: comments > 0 ? Math.round((sends / comments) * 100) : 0 },
    ],
  });
}

/** GET /api/contacts for TikTok. */
export async function tiktokContacts(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const rows = await new TikTokDb(env.DB, tenant.tenant_id).listPeople(url.searchParams.get("campaign_id") || null);
  return json({
    contacts: rows.map((r) => ({
      igsid: r.commenter_id,
      username: r.username,
      campaign_id: r.campaign_id,
      platform: "tiktok",
      state: "DONE",
      status_label: "replied",
      followed: false,
      email: null,
      updated_at: r.updated_at,
    })),
  });
}

/** GET /api/contacts/export for TikTok: the Instagram CSV columns, so one reader serves both. */
export async function tiktokContactsCsv(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const rows = await new TikTokDb(env.DB, tenant.tenant_id).listPeople(url.searchParams.get("campaign_id") || null);
  const lines = [["username", "igsid", "campaign_id", "status", "followed", "email", "updated_at"].join(",")];
  for (const r of rows) {
    lines.push([csv(r.username ?? ""), csv(r.commenter_id), csv(r.campaign_id), "replied", "no", "", new Date(r.updated_at * 1000).toISOString()].join(","));
  }
  return new Response(lines.join("\n"), {
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="chatmany-tiktok-contacts.csv"`,
    },
  });
}

function csv(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}
