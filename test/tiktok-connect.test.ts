// TikTok connect and disconnect on the control plane (contract 3.1): the PKCE verifier stays in
// the Worker, a state is single-use and lives 15 minutes, tokens are stored only encrypted, one
// tenant per TikTok account, and a disconnect or a tenant delete revokes and erases TikTok only
// where it should.

import { afterEach, describe, expect, it, vi } from "vitest";
import { TIKTOK_MCP_BASE } from "../src/api/tiktokMcp";
import { TIKTOK_SCOPES, pkceChallenge, sha256Hex } from "../src/auth/tiktokOauth";
import { handleHosted } from "../src/routes/hosted";
import { TenantDb } from "../src/tenant/db";
import { createTenant, getTenant } from "../src/tenant/registry";
import { TikTokDb, openTikTokSecret } from "../src/tenant/tiktokDb";
import type { HostedEnv } from "../src/types";
import { makeHostedEnv } from "./helpers/hostedEnv";
import { TT_ACCESS, TT_REFRESH, fakeTikTokServer } from "./helpers/fakeTikTokServer";

const ORIGIN = "https://chatmany.test";
const REDIRECT = "https://publikhq.com/api/chatmany/tiktok/callback";
const CLIENT_ID = "tt-client-public-id";
// publik's state: `tt1.<nonce>.<mac>`, 80 characters.
const STATE = `tt1.${"n".repeat(32)}.${"m".repeat(43)}`;

afterEach(() => vi.unstubAllGlobals());

async function call(env: HostedEnv, ctx: ExecutionContext, method: string, path: string, body?: unknown, token: string | null = "admin-token"): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = new Request(`${ORIGIN}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const res = await handleHosted(env, req, new URL(req.url), ctx);
  if (!res) throw new Error("route not handled");
  return res;
}

function setup(over: Partial<HostedEnv> = {}) {
  return makeHostedEnv({ TIKTOK_CLIENT_ID: CLIENT_ID, ...over });
}

async function authorize(env: HostedEnv, ctx: ExecutionContext, tenantId: string, state = STATE): Promise<URL> {
  const res = await call(env, ctx, "GET", `/hosted/tenants/${tenantId}/tiktok/authorize-url?redirect_uri=${encodeURIComponent(REDIRECT)}&state=${encodeURIComponent(state)}`);
  expect(res.status).toBe(200);
  return new URL(((await res.json()) as { url: string }).url);
}

async function connect(env: HostedEnv, ctx: ExecutionContext, tenantId: string, state = STATE): Promise<Response> {
  await authorize(env, ctx, tenantId, state);
  return await call(env, ctx, "POST", `/hosted/tenants/${tenantId}/tiktok/oauth`, { code: "code-from-tiktok", redirect_uri: REDIRECT, state });
}

describe("the TikTok routes stay behind the admin token", () => {
  it("refuses them without it", async () => {
    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, {});
    for (const [method, path] of [
      ["GET", `/hosted/tenants/${tenant.tenant_id}/tiktok/authorize-url?redirect_uri=${encodeURIComponent(REDIRECT)}&state=${STATE}`],
      ["POST", `/hosted/tenants/${tenant.tenant_id}/tiktok/oauth`],
      ["DELETE", `/hosted/tenants/${tenant.tenant_id}/tiktok`],
      ["DELETE", `/hosted/tenants/${tenant.tenant_id}/instagram`],
      ["GET", `/hosted/tenants/${tenant.tenant_id}/api/tiktok/status`],
    ] as const) {
      expect((await call(env, ctx, method, path, method === "POST" ? {} : undefined, null)).status).toBe(401);
    }
  });
});

describe("GET /hosted/tenants/{id}/tiktok/authorize-url", () => {
  it("builds the consent URL and keeps the PKCE verifier, encrypted, bound to the tenant and the state", async () => {
    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    const u = await authorize(env, ctx, tenant.tenant_id);

    expect(u.origin + u.pathname).toBe(`${TIKTOK_MCP_BASE}/oauth/tiktok/authorize`);
    expect(u.searchParams.get("response_type")).toBe("code");
    expect(u.searchParams.get("resource")).toBe(TIKTOK_MCP_BASE);
    expect(u.searchParams.get("client_id")).toBe(CLIENT_ID);
    expect(u.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(u.searchParams.get("state")).toBe(STATE);
    expect(u.searchParams.get("code_challenge_method")).toBe("S256");
    expect(u.searchParams.get("scope")).toBe(TIKTOK_SCOPES.join(" "));
    expect(u.toString()).toContain("scope=user.info.basic%20user.info.username");

    const row = await env.DB.prepare("SELECT * FROM tiktok_oauth_states WHERE tenant_id = ?").bind(tenant.tenant_id).first<Record<string, unknown>>();
    expect(row!.state_hash).toBe(await sha256Hex(STATE));
    expect(JSON.stringify(row)).not.toContain(STATE);
    const verifier = await openTikTokSecret(env, tenant.tenant_id, "pkce", String(row!.verifier_enc));
    expect(verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(u.searchParams.get("code_challenge")).toBe(await pkceChallenge(verifier));
    expect(Number(row!.expires_at) - Number(row!.created_at)).toBe(15 * 60);
    expect(u.toString()).not.toContain(verifier);
  });

  it("fails closed without a client id, with a non-https redirect, or a short state", async () => {
    const bare = makeHostedEnv();
    const t0 = await createTenant(bare.env, {});
    const q = `redirect_uri=${encodeURIComponent(REDIRECT)}&state=${STATE}`;
    const res = await call(bare.env, bare.ctx, "GET", `/hosted/tenants/${t0.tenant.tenant_id}/tiktok/authorize-url?${q}`);
    expect(res.status).toBe(503);
    expect(((await res.json()) as { error: string }).error).toBe("tiktok_not_configured");

    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, {});
    const base = `/hosted/tenants/${tenant.tenant_id}/tiktok/authorize-url`;
    const badRedirect = await call(env, ctx, "GET", `${base}?redirect_uri=http%3A%2F%2Fevil.test%2Fcb&state=${STATE}`);
    expect([badRedirect.status, ((await badRedirect.json()) as { error: string }).error]).toEqual([400, "bad_redirect_uri"]);
    const badState = await call(env, ctx, "GET", `${base}?redirect_uri=${encodeURIComponent(REDIRECT)}&state=short`);
    expect([badState.status, ((await badState.json()) as { error: string }).error]).toEqual([400, "bad_state"]);
  });
});

describe("POST /hosted/tenants/{id}/tiktok/oauth", () => {
  it("exchanges the code with the stored verifier, stores both tokens encrypted and starts the TikTok poll", async () => {
    const { env, ctx, dispatches } = setup();
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    const server = fakeTikTokServer();
    const res = await connect(env, ctx, tenant.tenant_id);
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(TT_ACCESS);
    expect(text).not.toContain(TT_REFRESH);
    expect(JSON.parse(text)).toEqual({
      ok: true,
      tiktok: {
        connected: true,
        username: "Mann.Ascends",
        display_name: "mann.ascends",
        avatar_url: "https://cdn.test/avatar.jpg?sig=1",
        is_business_account: false,
        expires_at: expect.any(Number),
        status: "active",
        paused_reason: null,
      },
    });

    // The token call: the code, the verifier of the authorize step, its redirect_uri, our client id.
    const row = await env.DB.prepare("SELECT 1 FROM tiktok_oauth_states").first();
    expect(row).toBeNull(); // used up
    expect(server.token).toHaveLength(1);
    expect(server.token[0]).toMatchObject({ grant_type: "authorization_code", code: "code-from-tiktok", redirect_uri: REDIRECT, client_id: CLIENT_ID });
    expect(server.token[0]!.code_verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(server.calls.map((c) => c.tool)).toEqual(["account_user_get"]);
    expect(server.calls[0]!.authorization).toBe(`Bearer ${TT_ACCESS}`);

    const account = (await new TikTokDb(env.DB, tenant.tenant_id).getAccount())!;
    expect(account.tiktok_user_id).toBe("mann.ascends");
    expect(account.is_business_account).toBe(0);
    expect(account.access_token_enc).not.toContain(TT_ACCESS);
    expect(account.refresh_token_enc).not.toContain(TT_REFRESH);
    expect(await openTikTokSecret(env, tenant.tenant_id, "access", account.access_token_enc)).toBe(TT_ACCESS);
    expect(await openTikTokSecret(env, tenant.tenant_id, "refresh", account.refresh_token_enc)).toBe(TT_REFRESH);
    expect(account.refresh_expires_at - account.access_expires_at).toBe(31536000 - 86400);

    expect(dispatches.map((d) => `${d.tenantId}${d.path}`)).toEqual([`${tenant.tenant_id}/tiktok/connected`]);
    // The Instagram side is untouched: the tenant is still waiting for Instagram.
    expect((await getTenant(env.DB, tenant.tenant_id))!.status).toBe("connecting");
  });

  it("uses a state once", async () => {
    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, {});
    const server = fakeTikTokServer();
    expect((await connect(env, ctx, tenant.tenant_id)).status).toBe(200);
    const again = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/tiktok/oauth`, { code: "c2", redirect_uri: REDIRECT, state: STATE });
    expect(again.status).toBe(400);
    expect(((await again.json()) as { error: string }).error).toBe("state_expired");
    expect(server.token).toHaveLength(1);
  });

  it("refuses a state older than 15 minutes, an unknown state, and another tenant's state", async () => {
    const { env, ctx } = setup();
    const a = (await createTenant(env, {})).tenant.tenant_id;
    const b = (await createTenant(env, {})).tenant.tenant_id;
    const server = fakeTikTokServer();
    await authorize(env, ctx, a);
    await env.DB.prepare("UPDATE tiktok_oauth_states SET expires_at = ?").bind(Math.floor(Date.now() / 1000) - 1).run();
    const old = await call(env, ctx, "POST", `/hosted/tenants/${a}/tiktok/oauth`, { code: "c", redirect_uri: REDIRECT, state: STATE });
    expect(((await old.json()) as { error: string }).error).toBe("state_expired");

    const unknown = await call(env, ctx, "POST", `/hosted/tenants/${a}/tiktok/oauth`, { code: "c", redirect_uri: REDIRECT, state: "x".repeat(80) });
    expect(((await unknown.json()) as { error: string }).error).toBe("state_expired");

    await authorize(env, ctx, a);
    const other = await call(env, ctx, "POST", `/hosted/tenants/${b}/tiktok/oauth`, { code: "c", redirect_uri: REDIRECT, state: STATE });
    expect(((await other.json()) as { error: string }).error).toBe("state_expired");
    expect(server.token).toEqual([]);
  });

  it("names each failure with its code", async () => {
    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, {});
    const server = fakeTikTokServer();
    const id = tenant.tenant_id;

    await authorize(env, ctx, id);
    const missing = await call(env, ctx, "POST", `/hosted/tenants/${id}/tiktok/oauth`, { redirect_uri: REDIRECT, state: STATE });
    expect([missing.status, ((await missing.json()) as { error: string }).error]).toEqual([400, "missing_code"]);

    server.tokenAnswer = { status: 400, body: { error: "invalid_grant", error_description: "Authorization code is expired." } };
    const rejected = await connect(env, ctx, id);
    expect([rejected.status, ((await rejected.json()) as { error: string }).error]).toEqual([400, "code_rejected"]);

    server.tokenAnswer = { status: 503, body: { error: "server_error" } };
    const down = await connect(env, ctx, id);
    expect([down.status, ((await down.json()) as { error: string }).error]).toEqual([502, "tiktok_exchange_failed"]);

    server.tokenAnswer = { status: 400, body: { error: "access_denied", error_description: "This account type is not supported for this app." } };
    const refused = await connect(env, ctx, id);
    expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([400, "tiktok_account_not_supported"]);

    expect(await new TikTokDb(env.DB, id).getAccount()).toBeNull();

    const bare = makeHostedEnv();
    const t = (await createTenant(bare.env, {})).tenant.tenant_id;
    const off = await call(bare.env, bare.ctx, "POST", `/hosted/tenants/${t}/tiktok/oauth`, { code: "c", redirect_uri: REDIRECT, state: STATE });
    expect([off.status, ((await off.json()) as { error: string }).error]).toEqual([503, "tiktok_not_configured"]);
  });

  it("does not require a Business Account", async () => {
    const { env, ctx } = setup();
    const { tenant } = await createTenant(env, {});
    const server = fakeTikTokServer();
    server.data.account_user_get = { username: "someone", display_name: "Someone", profile_image: "https://x", is_business_account: false };
    expect((await connect(env, ctx, tenant.tenant_id)).status).toBe(200);
  });

  it("keeps one TikTok account on one tenant", async () => {
    const { env, ctx } = setup();
    const a = (await createTenant(env, { publik_user_id: "ua" })).tenant.tenant_id;
    const b = (await createTenant(env, { publik_user_id: "ub" })).tenant.tenant_id;
    const server = fakeTikTokServer();
    expect((await connect(env, ctx, a)).status).toBe(200);
    // The same account under another case is the same account.
    server.data.account_user_get = { username: "MANN.ASCENDS", display_name: "x", profile_image: "https://x", is_business_account: false };
    const res = await connect(env, ctx, b);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("account_connected_elsewhere");
    expect(await new TikTokDb(env.DB, b).getAccount()).toBeNull();
    // The new tokens are dropped, not revoked (that could end tenant A's grant).
    expect(server.revokes).toEqual([]);
    // The same tenant connecting the same account again is fine.
    expect((await connect(env, ctx, a)).status).toBe(200);
  });
});

async function seedTikTokRows(env: HostedEnv, tenantId: string) {
  const tt = new TikTokDb(env.DB, tenantId);
  await tt.upsertCampaign({ campaign_id: "tk", platform: "tiktok", media_id: "v1", keywords: ["link"], exclude: [], public_reply: { enabled: true, texts: ["hi"] }, since: 1 });
  await tt.recordReply({ campaignId: "tk", commenterId: "p1", username: "fan", commentId: "c1", replyId: "r1" });
  await tt.logEvents([{ campaignId: "tk", type: "reply_posted", commenterId: "p1" }]);
  await tt.markCommentsProcessed([{ commentId: "c1", videoId: "v1", commenterId: "p1", campaignId: "tk", outcome: "replied" }]);
  await tt.claimReply("tt:reply:tk:p1");
}

async function seedInstagramRows(env: HostedEnv, tenantId: string) {
  const db = new TenantDb(env.DB, tenantId);
  await db.upsertCampaign(
    { campaign_id: "ig", media_id: "m1", keywords: ["link"], reward: { type: "link", value: "https://x.test" }, copy: { opening: "o", delivery: "d" } } as never,
    true,
  );
  await db.createConversation("igsid-1", "ig", "igfan", "DONE");
  await db.logEvent("ig", "comment_matched", "igsid-1");
  await db.claimSend("opening:ig:cm1");
}

async function count(env: HostedEnv, table: string, tenantId: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE tenant_id = ?`).bind(tenantId).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

describe("DELETE /hosted/tenants/{id}/tiktok", () => {
  it("revokes at TikTok, erases the TikTok rows, and leaves Instagram and other tenants alone", async () => {
    const { env, ctx, dispatches } = setup();
    const id = (await createTenant(env, { publik_user_id: "u1" })).tenant.tenant_id;
    const other = (await createTenant(env, { publik_user_id: "u2" })).tenant.tenant_id;
    const server = fakeTikTokServer();
    await connect(env, ctx, id);
    await seedTikTokRows(env, id);
    await seedInstagramRows(env, id);
    await seedTikTokRows(env, other);
    dispatches.length = 0;

    const res = await call(env, ctx, "DELETE", `/hosted/tenants/${id}/tiktok`);
    expect(await res.json()).toEqual({ ok: true, deleted: true });
    expect(dispatches.map((d) => d.path)).toEqual(["/tiktok/forget"]);
    expect(server.revokes).toEqual([
      { token: TT_REFRESH, client_id: CLIENT_ID, token_type_hint: "refresh_token" },
      { token: TT_ACCESS, client_id: CLIENT_ID, token_type_hint: "access_token" },
    ]);
    for (const t of ["tiktok_accounts", "tiktok_campaigns", "tiktok_people", "tiktok_events", "tiktok_comments"]) {
      expect(await count(env, t, id), t).toBe(0);
    }
    const claims = await env.DB.prepare("SELECT key FROM send_claims WHERE tenant_id = ?").bind(id).all<{ key: string }>();
    expect(claims.results.map((r) => r.key)).toEqual(["opening:ig:cm1"]);
    expect(await count(env, "campaigns", id)).toBe(1);
    expect(await count(env, "conversations", id)).toBe(1);
    expect(await count(env, "tiktok_people", other)).toBe(1);
    expect(await getTenant(env.DB, id)).not.toBeNull();

    const again = await call(env, ctx, "DELETE", `/hosted/tenants/${id}/tiktok`);
    expect(await again.json()).toEqual({ ok: true, deleted: false });
  });
});

describe("DELETE /hosted/tenants/{id} (the full erase)", () => {
  it("also revokes TikTok and erases the TikTok rows; the object is only retired", async () => {
    const { env, ctx, dispatches } = setup();
    const id = (await createTenant(env, { publik_user_id: "u1" })).tenant.tenant_id;
    const server = fakeTikTokServer();
    await connect(env, ctx, id);
    await seedTikTokRows(env, id);
    await seedInstagramRows(env, id);
    dispatches.length = 0;

    const res = await call(env, ctx, "DELETE", `/hosted/tenants/${id}`);
    expect(res.status).toBe(200);
    expect(dispatches.map((d) => d.path)).toEqual(["/retire"]);
    expect(server.revokes).toHaveLength(2);
    for (const t of ["tiktok_accounts", "tiktok_campaigns", "tiktok_people", "tiktok_events", "tiktok_comments", "campaigns", "conversations", "send_claims"]) {
      expect(await count(env, t, id), t).toBe(0);
    }
    expect(await getTenant(env.DB, id)).toBeNull();
  });
});
