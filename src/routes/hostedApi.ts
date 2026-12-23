// Per-tenant surface that publik's dashboard proxies to (path T: one publik Meta app for every
// creator). Everything here is reached only through the /hosted/* control plane, which has
// already checked the INFRA_ADMIN_TOKEN and resolved the tenant row; the creator's browser never
// talks to this Worker.
//
// Two jobs:
//   1. Connect: publik sends the creator to Instagram's consent screen with the URL built here,
//      then hands the returned code back. The code exchange happens in this Worker, so the
//      Instagram token goes straight from Instagram into this tenant's encrypted column and never
//      passes through publik.
//   2. The same JSON API the self-host UI uses (routes/api.ts), bound to one tenant's rows.
//      Payloads are kept identical on purpose so one UI contract serves both.

import { InstagramApiError, InstagramClient } from "../api/client";
import type { IgComment } from "../api/client";
import { buildAuthorizeUrl, exchangeCodeForShortLivedToken, exchangeForLongLivedToken } from "../auth/oauth";
import { validateCampaign } from "../config";
import { TenantDb, now } from "../tenant/db";
import { getTenant, getTenantByIgUser, patchTenant, saveTenantToken, tenantAccessToken, tenantView } from "../tenant/registry";
import { TOKEN_REJECTED_REASON } from "../tenant/runner";
import type { TenantRow } from "../tenant/registry";
import type { HostedEnv } from "../types";
import { json } from "./http";
import {
  isTikTokCampaign,
  saveTikTokCampaign,
  tiktokCampaignAction,
  tiktokCampaignList,
  tiktokContacts,
  tiktokContactsCsv,
  tiktokDashboard,
  tiktokMediaResponse,
  tiktokStatusResponse,
  wantsTikTok,
} from "./hostedTikTok";

/**
 * Answers to a write on a TikTok automation. The caller (hosted.ts) kicks the TikTok poll for
 * these instead of the Instagram one, so saving a TikTok automation never moves the Instagram poll.
 */
const tiktokWrites = new WeakSet<Response>();
export function isTikTokWrite(res: Response): boolean {
  return tiktokWrites.has(res);
}
function tiktokWrite(res: Response): Response {
  tiktokWrites.add(res);
  return res;
}

/** The shared publik Meta app (Instagram app id + secret). Absent on a path-L-only deployment. */
function sharedApp(env: HostedEnv): { appId: string; appSecret: string } | null {
  if (!env.APP_ID || !env.APP_SECRET) return null;
  return { appId: env.APP_ID, appSecret: env.APP_SECRET };
}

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

/** GET /hosted/tenants/{id}/authorize-url?redirect_uri=&state= — Instagram's consent URL. */
export function tenantAuthorizeUrl(env: HostedEnv, url: URL): Response {
  const app = sharedApp(env);
  if (!app) return fail(503, "shared_app_not_configured", "The Instagram connection is not set up yet.");
  const redirectUri = url.searchParams.get("redirect_uri") ?? "";
  const state = url.searchParams.get("state") ?? "";
  if (!isHttpsUrl(redirectUri)) return fail(400, "bad_redirect_uri", "redirect_uri must be an https URL.");
  if (state.length < 16) return fail(400, "bad_state", "state must be at least 16 characters.");
  return json({ url: buildAuthorizeUrl(app.appId, redirectUri, state) });
}

/**
 * POST /hosted/tenants/{id}/oauth {code, redirect_uri} — exchange the code, check the account,
 * store the token encrypted under this tenant's id. Returns `connected: true` only when the
 * tenant row now holds a usable token, so the caller knows to subscribe and arm the object.
 */
export async function tenantOAuth(
  env: HostedEnv,
  tenant: TenantRow,
  req: Request,
): Promise<{ response: Response; connected: boolean }> {
  const no = (response: Response) => ({ response, connected: false });
  const app = sharedApp(env);
  if (!app) return no(fail(503, "shared_app_not_configured", "The Instagram connection is not set up yet."));

  const body = (await safeJson(req)) as { code?: unknown; redirect_uri?: unknown };
  const code = typeof body.code === "string" ? body.code.replace(/#_$/, "") : "";
  const redirectUri = typeof body.redirect_uri === "string" ? body.redirect_uri : "";
  if (!code) return no(fail(400, "missing_code", "The authorization code is missing."));
  if (!isHttpsUrl(redirectUri)) return no(fail(400, "bad_redirect_uri", "redirect_uri must be an https URL."));

  let accessToken: string;
  let expiresIn: number;
  let shortUserId: string;
  try {
    const short = await exchangeCodeForShortLivedToken(app.appId, app.appSecret, redirectUri, code);
    console.log(`[chatmany] ${tenant.tenant_id}: OAuth granted ${JSON.stringify(short.permissions ?? "none reported")}`);
    shortUserId = short.userId;
    const long = await exchangeForLongLivedToken(env.GRAPH_VERSION, app.appSecret, short.accessToken);
    accessToken = long.accessToken;
    expiresIn = long.expiresIn;
  } catch (e) {
    return no(exchangeFailure(e));
  }

  let me;
  try {
    me = await new InstagramClient(accessToken, env.GRAPH_VERSION, "me").getMe();
  } catch (e) {
    return no(exchangeFailure(e));
  }
  if ((me.account_type ?? "").toUpperCase() === "PERSONAL") {
    return no(
      fail(400, "personal_account", "This is a personal Instagram account. Switch it to a Professional account, then connect again."),
    );
  }

  const igUserId = String(me.user_id ?? shortUserId);
  const holder = await getTenantByIgUser(env.DB, igUserId);
  if (holder && holder.tenant_id !== tenant.tenant_id) {
    return no(
      fail(409, "account_connected_elsewhere", "This Instagram account is already connected to another publik account."),
    );
  }

  await saveTenantToken(env, tenant.tenant_id, accessToken, now() + expiresIn);
  await patchTenant(env.DB, tenant.tenant_id, {
    ig_user_id: igUserId,
    // Meta's data-deletion callback names the creator by this id (schema 0006).
    ig_scoped_user_id: shortUserId,
    username: me.username ?? null,
    account_type: me.account_type ?? null,
    meta_app_id: app.appId,
    status: "active",
    paused_reason: null,
  });
  const fresh = await getTenant(env.DB, tenant.tenant_id);
  return { response: json({ ok: true, tenant: await tenantView(env.DB, fresh ?? tenant) }), connected: true };
}

/** What a long-lived Instagram token looks like: letters, digits and a few marks, no spaces. */
const TOKEN_SHAPE = /^[A-Za-z0-9_\-.|]{20,1024}$/;

/** A token made in the Meta dashboard is long-lived (about 60 days); the daily refresh keeps it alive. */
const PASTED_TOKEN_LIFETIME_SECONDS = 60 * 86400;

/**
 * POST /hosted/tenants/{id}/token {access_token} — connect with a token the creator made in
 * their OWN Meta app (Meta dashboard, "Generate token"). No app id and no app secret: polling
 * needs neither, and the token refresh call takes only the token. This is the way in while the
 * shared publik app waits for Meta approval, and it stays valid after.
 *
 * The token is checked against Instagram before anything is stored: it must name a
 * Professional account that no other tenant holds, and it must be able to read messages.
 * `meta_app_id` is set to null, which is how a row says "not the shared app".
 */
export async function tenantToken(
  env: HostedEnv,
  tenant: TenantRow,
  req: Request,
): Promise<{ response: Response; connected: boolean }> {
  const no = (response: Response) => ({ response, connected: false });
  const body = (await safeJson(req)) as { access_token?: unknown };
  const accessToken = typeof body.access_token === "string" ? body.access_token.trim() : "";
  if (!TOKEN_SHAPE.test(accessToken)) return no(fail(400, "bad_token", "That is not an Instagram access token."));

  let me;
  try {
    me = await new InstagramClient(accessToken, env.GRAPH_VERSION, "me").getMe();
  } catch (e) {
    return no(tokenFailure(e));
  }
  if (!me.user_id) return no(fail(400, "bad_token", "Instagram did not name an account for that token."));
  if ((me.account_type ?? "").toUpperCase() === "PERSONAL") {
    return no(
      fail(400, "personal_account", "This is a personal Instagram account. Switch it to a Professional account, then connect again."),
    );
  }

  const igUserId = String(me.user_id);
  const holder = await getTenantByIgUser(env.DB, igUserId);
  if (holder && holder.tenant_id !== tenant.tenant_id) {
    return no(
      fail(409, "account_connected_elsewhere", "This Instagram account is already connected to another publik account."),
    );
  }

  // A token with only the basic permission passes /me, then every reply fails. One read of the
  // inbox tells them apart now, while the creator still has the Meta dashboard open.
  try {
    await new InstagramClient(accessToken, env.GRAPH_VERSION, igUserId).getConversations(1);
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    const status = e instanceof InstagramApiError ? e.status : 0;
    if (status === 400 || status === 403) {
      if (/permission|not authorized|does not have/i.test(msg)) {
        return no(
          fail(400, "missing_permission", "That token cannot read messages. Add the messages and comments permissions, then make a new token."),
        );
      }
    }
    // Any other answer (a busy Instagram, an account with no inbox yet) does not stop the connect.
    console.warn(`[chatmany] ${tenant.tenant_id}: inbox check after a pasted token gave ${status}`);
  }

  await saveTenantToken(env, tenant.tenant_id, accessToken, now() + PASTED_TOKEN_LIFETIME_SECONDS);
  await patchTenant(env.DB, tenant.tenant_id, {
    ig_user_id: igUserId,
    ig_scoped_user_id: null,
    username: me.username ?? null,
    account_type: me.account_type ?? null,
    meta_app_id: null,
    status: "active",
    paused_reason: null,
  });
  const fresh = await getTenant(env.DB, tenant.tenant_id);
  return { response: json({ ok: true, tenant: await tenantView(env.DB, fresh ?? tenant) }), connected: true };
}

/** Instagram's answer to a pasted token, in words publik can show. The token is never echoed. */
function tokenFailure(e: unknown): Response {
  const status = e instanceof InstagramApiError ? e.status : 0;
  if (status >= 400 && status < 500 && status !== 429) {
    return fail(400, "bad_token", "Instagram did not accept that token.");
  }
  console.warn(`[chatmany] pasted token check failed (${status})`);
  return fail(502, "instagram_unreachable", "Instagram did not answer. Please try again.");
}

/**
 * Turn an Instagram-side failure into something publik can show. Before the app has Advanced
 * Access, an account with no role on the app gets through the consent screen but every Graph
 * call answers "Unsupported request" / "Insufficient Developer Role" — that is not the creator's
 * mistake, so it gets its own code.
 */
function exchangeFailure(e: unknown): Response {
  const msg = e instanceof Error ? e.message : String(e);
  const status = e instanceof InstagramApiError ? e.status : 0;
  if (/unsupported request|insufficient developer role|not been approved|app is not (live|approved)/i.test(msg)) {
    return fail(403, "app_not_approved_for_account", "publik is waiting for Meta approval, so this account cannot connect yet.");
  }
  if (/authorization code|code has (expired|been used)|redirect_uri/i.test(msg)) {
    return fail(400, "code_rejected", "Instagram did not accept the sign-in. Please connect again.");
  }
  console.warn(`[chatmany] OAuth exchange failed (${status}): ${msg.slice(0, 300)}`);
  return fail(502, "instagram_exchange_failed", "Instagram did not complete the connection. Please try again.");
}

/** True for the tenant API calls that change what the runner should be doing. */
export function isTenantApiWrite(subpath: string, method: string): boolean {
  return method === "POST" && subpath.startsWith("/campaigns");
}

/**
 * /hosted/tenants/{id}/api/* — routes/api.ts, one tenant at a time. `subpath` starts with "/".
 */
export async function tenantApi(
  env: HostedEnv,
  tenant: TenantRow,
  subpath: string,
  req: Request,
  url: URL,
): Promise<Response> {
  const method = req.method.toUpperCase();
  const db = new TenantDb(env.DB, tenant.tenant_id);

  if (subpath === "/status" && method === "GET") return await statusResponse(env, tenant);
  if (subpath === "/media" && method === "GET") return await mediaResponse(env, tenant);
  if (subpath === "/comments" && method === "GET") return await commentsResponse(env, tenant, url);
  if (subpath === "/comments/action" && method === "POST") return await commentAction(env, tenant, req);
  if (subpath === "/tiktok/status" && method === "GET") return await tiktokStatusResponse(env, tenant);
  if (subpath === "/tiktok/media" && method === "GET") return await tiktokMediaResponse(env, tenant);

  // Rule for old clients: without `platform` (or a TikTok campaign_id) everything below is the
  // Instagram answer of before; TikTok appears only when the request asks for it.
  if (subpath === "/campaigns" && method === "GET") {
    if (url.searchParams.get("platform") === "tiktok") return await tiktokCampaignList(env, tenant, url);
    const archived = url.searchParams.get("archived") === "1";
    const items = await db.getAllCampaigns({ archived });
    return json({
      campaigns: items.map((i) => ({ ...i.campaign, platform: "instagram", active: i.active, archived: i.archived, updated_at: i.updated_at })),
    });
  }
  if (subpath === "/campaigns" && method === "POST") {
    const payload = (await safeJson(req)) as { campaign?: unknown; active?: boolean };
    const platform = payload.campaign && typeof payload.campaign === "object" ? (payload.campaign as { platform?: unknown }).platform : undefined;
    if (platform === "tiktok") return tiktokWrite(await saveTikTokCampaign(env, tenant, payload.campaign, payload.active));
    if (platform !== undefined && platform !== null && platform !== "instagram") {
      return json({ error: 'campaign.platform must be "instagram" or "tiktok"' }, 400);
    }
    let campaign;
    try {
      campaign = validateCampaign(payload.campaign);
    } catch (e) {
      return json({ error: e instanceof Error ? e.message : String(e) }, 400);
    }
    // One id, one platform: an Instagram campaign never overwrites a TikTok automation.
    if (await isTikTokCampaign(env, tenant.tenant_id, campaign.campaign_id)) {
      return json({ error: "campaign_id is already used by a TikTok automation" }, 400);
    }
    // A new automation answers comments from now on. Without this, switching one on sent a DM to
    // every person who commented the keyword in the last 7 days, which the creator did not ask
    // for. An edit keeps the start time the automation already has.
    if (!campaign.since) {
      const existing = await db.getCampaign(campaign.campaign_id);
      campaign.since = existing ? existing.since : now();
      if (!campaign.since) delete campaign.since;
    }
    await db.upsertCampaign(campaign, payload.active ?? true);
    return json({ ok: true, campaign_id: campaign.campaign_id });
  }
  if (subpath === "/campaigns/status" && method === "POST") {
    const body = (await safeJson(req)) as { campaign_id?: string; active?: boolean };
    if (!body.campaign_id) return json({ error: "campaign_id required" }, 400);
    if (await isTikTokCampaign(env, tenant.tenant_id, body.campaign_id)) return tiktokWrite(await tiktokCampaignAction(env, tenant, "status", body));
    await db.setCampaignActive(body.campaign_id, Boolean(body.active));
    return json({ ok: true });
  }
  if (subpath === "/campaigns/archive" && method === "POST") {
    const body = (await safeJson(req)) as { campaign_id?: string; archived?: boolean };
    if (!body.campaign_id) return json({ error: "campaign_id required" }, 400);
    if (await isTikTokCampaign(env, tenant.tenant_id, body.campaign_id)) return tiktokWrite(await tiktokCampaignAction(env, tenant, "archive", body));
    await db.setCampaignArchived(body.campaign_id, Boolean(body.archived));
    return json({ ok: true });
  }
  if (subpath === "/campaigns/delete" && method === "POST") {
    const body = (await safeJson(req)) as { campaign_id?: string };
    if (!body.campaign_id) return json({ error: "campaign_id required" }, 400);
    if (await isTikTokCampaign(env, tenant.tenant_id, body.campaign_id)) return tiktokWrite(await tiktokCampaignAction(env, tenant, "delete", body));
    await db.deleteCampaign(body.campaign_id);
    return json({ ok: true });
  }

  if (subpath === "/dashboard" && method === "GET") {
    if (await wantsTikTok(env, tenant.tenant_id, url)) return await tiktokDashboard(env, tenant, url);
    return await dashboard(db, url);
  }
  if (subpath === "/contacts" && method === "GET") {
    if (await wantsTikTok(env, tenant.tenant_id, url)) return await tiktokContacts(env, tenant, url);
    const rows = await db.listConversations(url.searchParams.get("campaign_id"));
    return json({
      contacts: rows.map((r) => ({
        igsid: r.igsid,
        username: r.username,
        campaign_id: r.campaign_id,
        state: r.state,
        status_label: STATE_LABEL[r.state] ?? r.state,
        followed: r.followed === 1,
        email: r.email,
        updated_at: r.updated_at,
      })),
    });
  }
  if (subpath === "/contacts/export" && method === "GET") {
    if (await wantsTikTok(env, tenant.tenant_id, url)) return await tiktokContactsCsv(env, tenant, url);
    const rows = await db.listConversations(url.searchParams.get("campaign_id"));
    const header = ["username", "igsid", "campaign_id", "status", "followed", "email", "updated_at"];
    const lines = [header.join(",")];
    for (const r of rows) {
      lines.push(
        [
          csv(r.username ?? ""),
          csv(r.igsid),
          csv(r.campaign_id),
          csv(STATE_LABEL[r.state] ?? r.state),
          r.followed === 1 ? "yes" : "no",
          csv(r.email ?? ""),
          new Date(r.updated_at * 1000).toISOString(),
        ].join(","),
      );
    }
    return new Response(lines.join("\n"), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="chatmany-contacts.csv"`,
      },
    });
  }

  return json({ error: "not found" }, 404);
}

async function clientFor(env: HostedEnv, tenant: TenantRow): Promise<InstagramClient | null> {
  const token = await tenantAccessToken(env, tenant);
  if (!token || !tenant.ig_user_id) return null;
  return new InstagramClient(token, env.GRAPH_VERSION, tenant.ig_user_id);
}

async function statusResponse(env: HostedEnv, tenant: TenantRow): Promise<Response> {
  const client = await clientFor(env, tenant);
  if (!client) return json({ connected: false });
  const expiresAt = tenant.meta_token_expires_at ?? 0;
  // The picture URL is short-lived on Instagram's CDN, so it is read live and never stored. A
  // failure here must not make a connected account look disconnected.
  let picture: string | null = null;
  let username = tenant.username;
  let accountType = tenant.account_type;
  // Instagram can end a token long before its date (password change, removed app, security
  // reset). The poller marks that on the tenant row; the live read below sees it at once.
  let rejected = tenant.status === "paused_meta" && tenant.paused_reason === TOKEN_REJECTED_REASON;
  try {
    const me = await client.getMe();
    picture = me.profile_picture_url ?? null;
    username = me.username ?? username;
    accountType = me.account_type ?? accountType;
  } catch (e) {
    // keep the stored values
    if (e instanceof InstagramApiError && e.isTokenRejected) rejected = true;
  }
  return json({
    connected: true,
    username,
    account_type: accountType,
    profile_picture_url: picture,
    ig_user_id: tenant.ig_user_id,
    expires_at: expiresAt,
    expires_in_days: Math.max(0, Math.round((expiresAt - now()) / 86400)),
    token_expired: expiresAt <= now() || rejected,
    status: tenant.status,
    paused_reason: tenant.paused_reason,
  });
}

async function mediaResponse(env: HostedEnv, tenant: TenantRow): Promise<Response> {
  const client = await clientFor(env, tenant);
  if (!client) return json({ error: "not connected" }, 400);
  try {
    // 30 posts hid an older post that still gets comments (a creator's best post is often old).
    return json({ media: await client.getMedia(150) });
  } catch (e) {
    return json({ error: e instanceof Error ? e.message : String(e) }, 502);
  }
}

/** Instagram's ids are digits only, so an id can never add a path segment to a Graph call. */
const GRAPH_ID = /^\d{1,32}$/;
/** Instagram's own limit on a comment's length. */
const MAX_COMMENT_CHARS = 300;

/**
 * GET .../api/comments?media_id= — the newest comments on one of the creator's posts, read live
 * from Instagram. Nothing here is written to the database or to the log.
 */
async function commentsResponse(env: HostedEnv, tenant: TenantRow, url: URL): Promise<Response> {
  const mediaId = url.searchParams.get("media_id") ?? "";
  if (!GRAPH_ID.test(mediaId)) return json({ error: "media_id required" }, 400);
  const client = await clientFor(env, tenant);
  if (!client) return json({ error: "not connected" }, 400);
  const view = (c: IgComment) => ({
    id: c.id,
    text: c.text ?? "",
    username: c.username ?? c.from?.username ?? null,
    timestamp: c.timestamp ?? null,
    hidden: c.hidden === true,
    own: c.from?.id === tenant.ig_user_id || (Boolean(tenant.username) && (c.username ?? c.from?.username) === tenant.username),
  });
  try {
    const threads = await client.listCommentThreads(mediaId);
    return json({ comments: threads.map((t) => ({ ...view(t), replies: t.replies.map(view) })) });
  } catch (e) {
    return commentFailure(tenant, "list", e);
  }
}

/**
 * POST .../api/comments/action {action, comment_id, text?} — the creator presses Reply, Hide,
 * Unhide or Delete on one comment. Only a press in the page gets here; no automation calls it.
 * The tenant's own token decides what it may touch: Instagram refuses comments on other
 * accounts' posts.
 */
async function commentAction(env: HostedEnv, tenant: TenantRow, req: Request): Promise<Response> {
  const body = (await safeJson(req)) as { action?: unknown; comment_id?: unknown; text?: unknown };
  const id = typeof body.comment_id === "string" ? body.comment_id : "";
  if (!GRAPH_ID.test(id)) return json({ error: "comment_id required" }, 400);
  const action = body.action;
  if (action !== "reply" && action !== "hide" && action !== "unhide" && action !== "delete") {
    return json({ error: "comment_action_unknown" }, 400);
  }
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (action === "reply" && (!text || text.length > MAX_COMMENT_CHARS)) return json({ error: "comment_text" }, 400);
  const client = await clientFor(env, tenant);
  if (!client) return json({ error: "not connected" }, 400);
  try {
    if (action === "reply") return json({ ok: true, id: (await client.replyToComment(id, text)).id ?? null });
    if (action === "delete") await client.deleteComment(id);
    else await client.setCommentHidden(id, action === "hide");
    return json({ ok: true });
  } catch (e) {
    return commentFailure(tenant, action, e);
  }
}

function commentFailure(tenant: TenantRow, what: string, e: unknown): Response {
  const err = e instanceof InstagramApiError ? e : null;
  console.warn(`[chatmany] ${tenant.tenant_id}: comment ${what} failed (${err?.status ?? 0}/${err?.code ?? "-"})`);
  if (err?.isTokenRejected) return json({ error: "comment_reconnect" }, 400);
  if (err?.isRateLimit) return json({ error: "comment_rate_limit" }, 400);
  if (err && err.status >= 400 && err.status < 500) return json({ error: "comment_refused" }, 400);
  return json({ error: "instagram_unreachable" }, 502);
}

async function dashboard(db: TenantDb, url: URL): Promise<Response> {
  const campaignId = url.searchParams.get("campaign_id");
  const days = Math.max(1, Math.min(365, Number(url.searchParams.get("days")) || 30));
  const counts = await db.eventCountsByType(campaignId, now() - days * 86400);
  const comments = counts.comment_matched;
  const pct = (n: number) => (comments > 0 ? Math.round((n / comments) * 100) : 0);
  return json({
    campaign_id: campaignId,
    days,
    cards: {
      comments,
      sends: counts.opening_sent,
      clicks: counts.button_clicked,
      ctr: counts.opening_sent > 0 ? Math.round((counts.button_clicked / counts.opening_sent) * 100) : 0,
      follows: counts.follow_confirmed,
      emails: counts.email_captured,
      delivered: counts.delivered,
    },
    funnel: [
      { label: "Commented", value: comments, pct: 100 },
      { label: "Clicked", value: counts.button_clicked, pct: pct(counts.button_clicked) },
      { label: "Followed", value: counts.follow_confirmed, pct: pct(counts.follow_confirmed) },
      { label: "Gave email", value: counts.email_captured, pct: pct(counts.email_captured) },
      { label: "Delivered", value: counts.delivered, pct: pct(counts.delivered) },
    ],
  });
}

const STATE_LABEL: Record<string, string> = {
  NEW: "opening",
  AWAITING_TAP: "opening sent",
  AWAITING_FOLLOW: "awaiting follow",
  AWAITING_EMAIL: "awaiting email",
  DELIVER: "delivering",
  DONE: "delivered",
};

function csv(v: string): string {
  return /[",\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v;
}

async function safeJson(req: Request): Promise<Record<string, unknown>> {
  try {
    return (await req.json()) as Record<string, unknown>;
  } catch {
    return {};
  }
}
