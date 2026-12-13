// The tenant API with TikTok (contract 3.2), the Instagram-only disconnect, the tenant view's
// tiktok_connected, and the cron for TikTok-only tenants. The rule for old clients runs through
// all of it: a request without `platform` gets exactly the Instagram answer of before.

import { afterEach, describe, expect, it, vi } from "vitest";
import { fanOutTick, handleHosted } from "../src/routes/hosted";
import { TenantDb } from "../src/tenant/db";
import { createTenant, getTenant, patchTenant } from "../src/tenant/registry";
import { TikTokDb, sealTikTokSecret } from "../src/tenant/tiktokDb";
import type { HostedEnv } from "../src/types";
import { makeHostedEnv } from "./helpers/hostedEnv";
import { fakeTikTokServer } from "./helpers/fakeTikTokServer";

const ORIGIN = "https://chatmany.test";
const IG_TOKEN = "IGAAown-app-token-0123456789abcdefghij";

afterEach(() => vi.unstubAllGlobals());

async function call(env: HostedEnv, ctx: ExecutionContext, method: string, path: string, body?: unknown): Promise<Response> {
  const req = new Request(`${ORIGIN}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: "Bearer admin-token" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleHosted(env, req, new URL(req.url), ctx);
  if (!res) throw new Error("route not handled");
  return res;
}

async function getJson<T = Record<string, unknown>>(env: HostedEnv, ctx: ExecutionContext, path: string): Promise<T> {
  return (await (await call(env, ctx, "GET", path)).json()) as T;
}

/** Connect TikTok straight in the database (the OAuth route has its own test). */
async function connectTikTok(env: HostedEnv, tenantId: string, opts: { username?: string; accessExpiresIn?: number } = {}): Promise<void> {
  const t = Math.floor(Date.now() / 1000);
  await new TikTokDb(env.DB, tenantId).saveAccount({
    tiktok_user_id: (opts.username ?? "creator").toLowerCase(),
    username: opts.username ?? "creator",
    display_name: "Creator",
    is_business_account: null,
    access_token_enc: await sealTikTokSecret(env, tenantId, "access", "tt-access"),
    refresh_token_enc: await sealTikTokSecret(env, tenantId, "refresh", "tt-refresh"),
    access_expires_at: t + (opts.accessExpiresIn ?? 86400),
    refresh_expires_at: t + 365 * 86400,
    scope: null,
  });
}

function ttCampaign(id: string, over: Record<string, unknown> = {}) {
  return { campaign_id: id, name: id, platform: "tiktok", media_id: "7716907360157043982", keywords: ["link"], public_reply: { enabled: true, texts: ["Sent!"] }, ...over };
}

function igCampaign(id: string) {
  return {
    campaign_id: id,
    name: id,
    media_id: "media-1",
    keywords: ["link"],
    deliver_in_opening: true,
    reward: { type: "link", value: "https://publikhq.com/x" },
    copy: { opening: "here it is {reward}", delivery: "here you go {reward}" },
  };
}

/** Instagram for a pasted token (the /token route): /me, then one read of the inbox. */
function stubInstagram(userId = "222"): void {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    if (u.hostname === "graph.instagram.com" && u.pathname.endsWith("/me")) return reply({ user_id: userId, username: "igcreator", account_type: "MEDIA_CREATOR" });
    if (u.hostname === "graph.instagram.com" && u.pathname.endsWith("/conversations")) return reply({ data: [] });
    return reply({ error: { message: "unexpected call" } }, 500);
  });
}

describe("GET /api/tiktok/status", () => {
  it("says not connected, then the account with its live avatar", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/tiktok/status`)).toEqual({ connected: false });

    const server = fakeTikTokServer();
    await connectTikTok(env, id);
    const status = await getJson(env, ctx, `/hosted/tenants/${id}/api/tiktok/status`);
    expect(status).toEqual({
      connected: true,
      username: "creator",
      display_name: "Creator",
      avatar_url: "https://cdn.test/avatar.jpg?sig=1",
      is_business_account: null,
      expires_at: expect.any(Number),
      status: "active",
      paused_reason: null,
    });
    expect(server.calls.map((c) => c.tool)).toEqual(["account_user_get"]);
    // The avatar is never stored.
    expect(JSON.stringify(await new TikTokDb(env.DB, id).exportAll())).not.toContain("avatar.jpg");
  });

  it("shows paused_credit when the publik balance is empty, and needs_reconnect without calling TikTok", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const server = fakeTikTokServer();
    await connectTikTok(env, id);
    await patchTenant(env.DB, id, { status: "paused_credit", paused_reason: "Replies paused: the publik balance is empty" });
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/tiktok/status`)).toMatchObject({ status: "paused_credit", paused_reason: "Replies paused: the publik balance is empty" });

    await new TikTokDb(env.DB, id).patchAccount({ status: "needs_reconnect", paused_reason: "TikTok asks you to connect again." });
    server.calls.length = 0;
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/tiktok/status`)).toMatchObject({ connected: true, status: "needs_reconnect", avatar_url: null });
    expect(server.calls).toEqual([]);
  });
});

describe("GET /api/tiktok/media", () => {
  it("lists the videos in Instagram's field names", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const notConnected = await call(env, ctx, "GET", `/hosted/tenants/${id}/api/tiktok/media`);
    expect(notConnected.status).toBe(400);
    expect(await notConnected.json()).toEqual({ error: "not connected" });

    const server = fakeTikTokServer();
    await connectTikTok(env, id);
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/tiktok/media`)).toEqual({
      media: [
        {
          id: "7716907360157043982",
          caption: "first",
          media_type: "VIDEO",
          media_url: null,
          thumbnail_url: "https://cdn.test/t1.jpg",
          permalink: "https://www.tiktok.com/@mann.ascends/video/7716907360157043982",
          like_count: 67,
          comments_count: 2,
        },
      ],
    });
    expect(server.calls[0]!.args).toMatchObject({ max_count: 20 });
  });

  it("asks the tenant's object to refresh a token about to lapse (only the object refreshes)", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    fakeTikTokServer();
    await connectTikTok(env, id, { accessExpiresIn: 120 });
    await call(env, ctx, "GET", `/hosted/tenants/${id}/api/tiktok/media`);
    expect(dispatches.map((d) => d.path)).toEqual(["/tiktok/refresh"]);
  });
});

describe("POST /api/campaigns with platform tiktok", () => {
  it("needs a connected TikTok account", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const res = await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("tk"), active: true });
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({ error: "not connected" });
  });

  it("refuses a bad shape", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await connectTikTok(env, id);
    for (const bad of [
      ttCampaign("a", { public_reply: { enabled: true, texts: ["1", "2", "3", "4", "5", "6"] } }),
      ttCampaign("b", { public_reply: { enabled: true, texts: ["x".repeat(151)] } }),
      ttCampaign("c", { public_reply: { enabled: true, texts: [] } }),
      ttCampaign("d", { public_reply: { enabled: false, texts: ["hi"] } }),
      ttCampaign("e", { public_reply: undefined }),
      ttCampaign("f", { keywords: [] }),
      ttCampaign("g", { media_id: "" }),
      { ...ttCampaign("h"), platform: "snapchat" },
    ]) {
      const res = await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: bad, active: true });
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect(typeof ((await res.json()) as { error: string }).error).toBe("string");
    }
  });

  it("saves one with a start time, without reward or copy, and kicks only the TikTok poll", async () => {
    const { env, ctx, dispatches, settled } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await connectTikTok(env, id);
    const before = Math.floor(Date.now() / 1000);
    const emoji = "🎉".repeat(150); // 150 characters as TikTok counts them
    const res = await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, {
      campaign: { ...ttCampaign("tk", { public_reply: { enabled: true, texts: ["Sent!", emoji] } }), reward: { type: "link", value: "https://x" }, copy: { opening: "o", delivery: "d" } },
      active: true,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, campaign_id: "tk" });
    await settled();
    expect(dispatches.map((d) => d.path)).toEqual(["/tiktok/kick"]);

    const saved = (await new TikTokDb(env.DB, id).getCampaign("tk"))!;
    expect(saved).not.toHaveProperty("reward");
    expect(saved).not.toHaveProperty("copy");
    expect(saved.since).toBeGreaterThanOrEqual(before);
    const row = await env.DB.prepare("SELECT config_json FROM tiktok_campaigns WHERE tenant_id = ?").bind(id).first<{ config_json: string }>();
    expect(row!.config_json).not.toContain("reward");

    // An edit keeps the start time.
    await env.DB.prepare("UPDATE tiktok_campaigns SET config_json = json_set(config_json, '$.since', 1000)").run();
    await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("tk", { keywords: ["pdf"] }), active: true });
    expect((await new TikTokDb(env.DB, id).getCampaign("tk"))!.since).toBe(1000);
    // Nothing reached the Instagram table.
    expect(await new TenantDb(env.DB, id).getAllCampaigns()).toEqual([]);
  });

  it("never lets one platform's automation take the other's id", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await connectTikTok(env, id);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: igCampaign("x"), active: true })).status).toBe(200);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("x"), active: true })).status).toBe(400);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("y"), active: true })).status).toBe(200);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: igCampaign("y"), active: true })).status).toBe(400);
    // An Instagram campaign that says platform "instagram" (an echo of the list) is still Instagram.
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: { ...igCampaign("z"), platform: "instagram" }, active: true })).status).toBe(200);
  });
});

/** A tenant with one Instagram and one TikTok automation, people and events on both. */
async function bothPlatforms() {
  const h = makeHostedEnv();
  const { env, ctx } = h;
  const id = (await createTenant(env, { publik_user_id: "u1" })).tenant.tenant_id;
  await connectTikTok(env, id);
  await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: igCampaign("ig"), active: true });
  await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("tk"), active: true });
  const db = new TenantDb(env.DB, id);
  await db.createConversation("igsid-1", "ig", "igfan", "DONE");
  await db.logEvents([
    { campaignId: "ig", type: "comment_matched", igsid: "igsid-1" },
    { campaignId: "ig", type: "opening_sent", igsid: "igsid-1" },
  ]);
  const tt = new TikTokDb(env.DB, id);
  await tt.recordReply({ campaignId: "tk", commenterId: "a".repeat(64), username: "fan", commentId: "c1", replyId: "r1" });
  await tt.logEvents([
    { campaignId: "tk", type: "comment_matched", commenterId: "p1" },
    { campaignId: "tk", type: "comment_matched", commenterId: "p2" },
    { campaignId: "tk", type: "reply_posted", commenterId: "p1" },
  ]);
  await tt.claimReply("tt:reply:tk:p1");
  await h.settled();
  h.dispatches.length = 0;
  return { ...h, id };
}

describe("the rule for old clients", () => {
  it("lists only Instagram campaigns without platform, each marked; TikTok only when asked", async () => {
    const { env, ctx, id } = await bothPlatforms();
    const ig = await getJson<{ campaigns: Array<Record<string, unknown>> }>(env, ctx, `/hosted/tenants/${id}/api/campaigns`);
    expect(ig.campaigns.map((c) => [c.campaign_id, c.platform])).toEqual([["ig", "instagram"]]);
    expect(ig.campaigns[0]).toMatchObject({ reward: { type: "link" }, active: true, archived: false });
    const tt = await getJson<{ campaigns: Array<Record<string, unknown>> }>(env, ctx, `/hosted/tenants/${id}/api/campaigns?platform=tiktok`);
    expect(tt.campaigns).toEqual([
      expect.objectContaining({ campaign_id: "tk", platform: "tiktok", media_id: "7716907360157043982", public_reply: { enabled: true, texts: ["Sent!"] }, active: true, archived: false }),
    ]);
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/campaigns?platform=instagram&archived=1`)).toEqual({ campaigns: [] });
  });

  it("keeps the dashboard Instagram-only without platform, and gives TikTok's when asked or named", async () => {
    const { env, ctx, id } = await bothPlatforms();
    const ig = await getJson<{ cards: Record<string, number>; funnel: Array<{ label: string }> }>(env, ctx, `/hosted/tenants/${id}/api/dashboard?days=30`);
    expect(ig.cards).toMatchObject({ comments: 1, sends: 1 });
    expect(ig.funnel.map((f) => f.label)).toEqual(["Commented", "Clicked", "Followed", "Gave email", "Delivered"]);

    const expected = {
      campaign_id: null,
      days: 30,
      cards: { comments: 2, sends: 1, clicks: 0, ctr: 0, follows: 0, emails: 0, delivered: 0 },
      funnel: [
        { label: "Commented", value: 2, pct: 100 },
        { label: "Replied", value: 1, pct: 50 },
      ],
    };
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/dashboard?days=30&platform=tiktok`)).toEqual(expected);
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/dashboard?days=30&campaign_id=tk`)).toEqual({ ...expected, campaign_id: "tk" });
    // An explicit platform=instagram wins over a TikTok id.
    const named = await getJson<{ cards: Record<string, number> }>(env, ctx, `/hosted/tenants/${id}/api/dashboard?campaign_id=tk&platform=instagram`);
    expect(named.cards.comments).toBe(0);
  });

  it("keeps contacts and the export Instagram-only without platform", async () => {
    const { env, ctx, id } = await bothPlatforms();
    const ig = await getJson<{ contacts: Array<Record<string, unknown>> }>(env, ctx, `/hosted/tenants/${id}/api/contacts`);
    expect(ig.contacts).toHaveLength(1);
    expect(Object.keys(ig.contacts[0]!).sort()).toEqual(["campaign_id", "email", "followed", "igsid", "state", "status_label", "updated_at", "username"]);

    const ttRow = {
      igsid: "a".repeat(64),
      username: "fan",
      campaign_id: "tk",
      platform: "tiktok",
      state: "DONE",
      status_label: "replied",
      followed: false,
      email: null,
      updated_at: expect.any(Number),
    };
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/contacts?platform=tiktok`)).toEqual({ contacts: [ttRow] });
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/contacts?campaign_id=tk`)).toEqual({ contacts: [ttRow] });

    const igCsv = await (await call(env, ctx, "GET", `/hosted/tenants/${id}/api/contacts/export`)).text();
    expect(igCsv).toContain("igfan");
    expect(igCsv).not.toContain("fan,a");
    const ttRes = await call(env, ctx, "GET", `/hosted/tenants/${id}/api/contacts/export?platform=tiktok`);
    expect(ttRes.headers.get("content-disposition")).toContain("chatmany-tiktok-contacts.csv");
    const lines = (await ttRes.text()).split("\n");
    expect(lines[0]).toBe("username,igsid,campaign_id,status,followed,email,updated_at");
    expect(lines[1]).toMatch(new RegExp(`^fan,${"a".repeat(64)},tk,replied,no,,\\d{4}-`));
  });

  it("switches, archives and deletes a TikTok automation by id and kicks only the TikTok poll", async () => {
    const { env, ctx, id, dispatches, settled } = await bothPlatforms();
    const base = `/hosted/tenants/${id}/api/campaigns`;
    await call(env, ctx, "POST", `${base}/status`, { campaign_id: "tk", active: false });
    await call(env, ctx, "POST", `${base}/archive`, { campaign_id: "tk", archived: true });
    expect(await getJson(env, ctx, `${base}?platform=tiktok&archived=1`)).toMatchObject({ campaigns: [{ campaign_id: "tk", active: false, archived: true }] });
    await call(env, ctx, "POST", `${base}/status`, { campaign_id: "ig", active: false });
    await settled();
    expect(dispatches.map((d) => d.path)).toEqual(["/tiktok/kick", "/tiktok/kick", "/kick"]);

    await call(env, ctx, "POST", `${base}/delete`, { campaign_id: "tk" });
    const tt = new TikTokDb(env.DB, id);
    expect(await tt.getAllCampaigns({ archived: true })).toEqual([]);
    expect(await tt.listPeople(null)).toEqual([]);
    expect(await tt.eventCountsByType(null, 0)).toEqual({ comment_matched: 0, reply_posted: 0, reply_unclear: 0 });
    const claims = await env.DB.prepare("SELECT key FROM send_claims WHERE tenant_id = ?").bind(id).all<{ key: string }>();
    expect(claims.results).toEqual([]);
    // The Instagram automation is still there (switched off above).
    expect((await getJson<{ campaigns: unknown[] }>(env, ctx, base)).campaigns).toHaveLength(1);
  });
});

describe("the tenant view's tiktok_connected", () => {
  it("says whether the tenant has a TikTok account, in one view and in lists, and keeps every other field", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" })).tenant.tenant_id;
    const before = await getJson<{ tenant: Record<string, unknown> }>(env, ctx, `/hosted/tenants/${id}`);
    expect(before.tenant.tiktok_connected).toBe(false);
    expect(Object.keys(before.tenant).sort()).toEqual(
      ["created_at", "ig_scoped_user_id", "ig_user_id", "mode", "paused_reason", "publik_user_id", "status", "tenant_id", "tiktok_connected", "token_expires_at", "username", "webhook_verified"].sort(),
    );
    await connectTikTok(env, id);
    expect((await getJson<{ tenant: { tiktok_connected: boolean } }>(env, ctx, `/hosted/tenants/${id}`)).tenant.tiktok_connected).toBe(true);
    const list = await getJson<{ tenants: Array<{ tiktok_connected: boolean }> }>(env, ctx, `/hosted/tenants?publik_user_id=u1`);
    expect(list.tenants.map((t) => t.tiktok_connected)).toEqual([true]);
    const again = await call(env, ctx, "POST", "/hosted/tenants", { publik_user_id: "u1", meta_app_kind: "publik" });
    expect(((await again.json()) as { tenant: { tiktok_connected: boolean } }).tenant.tiktok_connected).toBe(true);
  });
});

describe("DELETE /hosted/tenants/{id}/instagram (a tenant that keeps TikTok)", () => {
  it("erases the Instagram side only, keeps TikTok running, and a later Instagram connect works", async () => {
    const { env, ctx, dispatches, settled } = makeHostedEnv();
    const id = (await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" })).tenant.tenant_id;
    const other = (await createTenant(env, { publik_user_id: "u2", meta_app_kind: "publik" })).tenant.tenant_id;
    stubInstagram("222");
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/token`, { access_token: IG_TOKEN })).status).toBe(200);
    await connectTikTok(env, id);
    await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: igCampaign("ig"), active: true });
    await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: ttCampaign("tk"), active: true });
    const db = new TenantDb(env.DB, id);
    await db.createConversation("igsid-1", "ig", "igfan", "DONE");
    await db.logEvent("ig", "opening_sent", "igsid-1");
    await db.claimSend("opening:ig:cm1");
    await db.markCommentProcessed("cm1", "igsid-1", "ig");
    await db.claimMeteredEvent("c:cm1");
    await db.addUsage("chatmany.event", 3);
    const tt = new TikTokDb(env.DB, id);
    await tt.recordReply({ campaignId: "tk", commenterId: "p1", username: "fan", commentId: "c1", replyId: null });
    await tt.claimReply("tt:reply:tk:p1");
    // Another tenant's Instagram rows.
    const otherDb = new TenantDb(env.DB, other);
    await otherDb.upsertCampaign(igCampaign("ig") as never, true);
    await otherDb.createConversation("igsid-9", "ig", "someone", "DONE");
    await settled();
    dispatches.length = 0;

    const res = await call(env, ctx, "DELETE", `/hosted/tenants/${id}/instagram`);
    expect(await res.json()).toEqual({ ok: true, deleted: true });
    expect(dispatches.map((d) => d.path)).toEqual(["/instagram/forget"]);

    // Instagram: gone.
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/status`)).toEqual({ connected: false });
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/campaigns`)).toEqual({ campaigns: [] });
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/contacts`)).toEqual({ contacts: [] });
    const row = (await getTenant(env.DB, id))!;
    expect(row).toMatchObject({ status: "connecting", ig_user_id: null, username: null, account_type: null, meta_token_encrypted: null, meta_token_expires_at: null });
    for (const t of ["processed_comments", "events", "metered_events"]) {
      const n = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${t} WHERE tenant_id = ?`).bind(id).first<{ n: number }>();
      expect(n!.n, t).toBe(0);
    }
    const claims = await env.DB.prepare("SELECT key FROM send_claims WHERE tenant_id = ?").bind(id).all<{ key: string }>();
    expect(claims.results.map((r) => r.key)).toEqual(["tt:reply:tk:p1"]);
    // Billing counts stay.
    expect((await db.usageForMonth()).map((r) => r.slug)).toEqual(["chatmany.event"]);

    // TikTok: intact.
    expect((await getJson<{ campaigns: unknown[] }>(env, ctx, `/hosted/tenants/${id}/api/campaigns?platform=tiktok`)).campaigns).toHaveLength(1);
    expect((await getJson<{ contacts: unknown[] }>(env, ctx, `/hosted/tenants/${id}/api/contacts?platform=tiktok`)).contacts).toHaveLength(1);
    expect((await getJson<{ tenant: { tiktok_connected: boolean } }>(env, ctx, `/hosted/tenants/${id}`)).tenant.tiktok_connected).toBe(true);

    // The other tenant: untouched.
    expect(await otherDb.getAllCampaigns()).toHaveLength(1);
    expect(await otherDb.listConversations(null)).toHaveLength(1);

    // The tenant is now a TikTok-only tenant: the cron restarts its TikTok poll.
    dispatches.length = 0;
    await fanOutTick(env);
    expect(dispatches.map((d) => `${d.tenantId}${d.path}`)).toEqual([`${id}/tiktok/arm`]);

    // Instagram can connect again on the same tenant.
    stubInstagram("222");
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/token`, { access_token: IG_TOKEN })).status).toBe(200);
    expect((await getTenant(env.DB, id))!.status).toBe("active");
    expect(await getJson(env, ctx, `/hosted/tenants/${id}/api/status`)).toMatchObject({ connected: true });
  });

  it("says deleted:false when no Instagram connection existed", async () => {
    const { env, ctx } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await connectTikTok(env, id);
    expect(await (await call(env, ctx, "DELETE", `/hosted/tenants/${id}/instagram`)).json()).toEqual({ ok: true, deleted: false });
  });
});

describe("the cron restarts TikTok-only tenants", () => {
  it("arms a TikTok-only tenant's TikTok poll and leaves the Instagram pass as it was", async () => {
    const { env, dispatches } = makeHostedEnv();
    const ig = (await createTenant(env, {})).tenant.tenant_id;
    const both = (await createTenant(env, {})).tenant.tenant_id;
    const ttOnly = (await createTenant(env, {})).tenant.tenant_id;
    const reconnect = (await createTenant(env, {})).tenant.tenant_id;
    const idle = (await createTenant(env, {})).tenant.tenant_id;
    await patchTenant(env.DB, ig, { status: "active" });
    await patchTenant(env.DB, both, { status: "active" });
    await connectTikTok(env, both, { username: "both" });
    await connectTikTok(env, ttOnly, { username: "only" });
    await connectTikTok(env, reconnect, { username: "gone" });
    await new TikTokDb(env.DB, reconnect).patchAccount({ status: "needs_reconnect" });

    await fanOutTick(env);
    const got = dispatches.map((d) => `${d.tenantId}${d.path}`).sort();
    expect(got).toEqual([`${both}/arm`, `${ig}/arm`, `${ttOnly}/tiktok/arm`].sort());
    expect(got.some((g) => g.startsWith(idle) || g.startsWith(reconnect))).toBe(false);
  });
});

describe("GET /hosted/tenants/{id}/export", () => {
  it("includes the TikTok rows and no TikTok token", async () => {
    const { env, ctx, id } = await bothPlatforms();
    const res = await call(env, ctx, "GET", `/hosted/tenants/${id}/export`);
    const body = (await res.json()) as Record<string, unknown[]>;
    expect(body.campaigns).toHaveLength(1);
    expect(body.tiktok_campaigns).toHaveLength(1);
    expect(body.tiktok_people).toHaveLength(1);
    expect(body.tiktok_events).toHaveLength(3);
    expect(body.tiktok_accounts).toEqual([expect.objectContaining({ username: "creator" })]);
    const text = JSON.stringify(body);
    expect(text).not.toContain("_enc");
    expect(text).not.toContain("tt-access");
  });
});

describe("before migration 0008 is applied", () => {
  it("every Instagram route still works", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    for (const t of ["tiktok_accounts", "tiktok_oauth_states", "tiktok_campaigns", "tiktok_comments", "tiktok_people", "tiktok_events"]) {
      await env.DB.prepare(`DROP TABLE ${t}`).run();
    }
    const id = (await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" })).tenant.tenant_id;
    await patchTenant(env.DB, id, { status: "active" });
    expect((await getJson<{ tenant: { tiktok_connected: boolean } }>(env, ctx, `/hosted/tenants/${id}`)).tenant.tiktok_connected).toBe(false);
    expect((await getJson<{ tenants: unknown[] }>(env, ctx, `/hosted/tenants?publik_user_id=u1`)).tenants).toHaveLength(1);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns`, { campaign: igCampaign("ig"), active: true })).status).toBe(200);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${id}/api/campaigns/status`, { campaign_id: "ig", active: true })).status).toBe(200);
    expect((await getJson<{ campaigns: unknown[] }>(env, ctx, `/hosted/tenants/${id}/api/campaigns`)).campaigns).toHaveLength(1);
    expect((await call(env, ctx, "GET", `/hosted/tenants/${id}/api/dashboard?campaign_id=ig`)).status).toBe(200);
    expect((await call(env, ctx, "GET", `/hosted/tenants/${id}/api/contacts?campaign_id=ig`)).status).toBe(200);
    expect((await call(env, ctx, "GET", `/hosted/tenants/${id}/export`)).status).toBe(200);
    dispatches.length = 0;
    await fanOutTick(env);
    expect(dispatches.map((d) => d.path)).toEqual(["/arm"]);
    expect((await call(env, ctx, "DELETE", `/hosted/tenants/${id}`)).status).toBe(200);
    expect(await getTenant(env.DB, id)).toBeNull();
  });
});
