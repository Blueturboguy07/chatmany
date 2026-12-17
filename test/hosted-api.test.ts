// The creator-facing surface publik proxies to (path T): connect through the shared publik Meta
// app, then the per-tenant JSON API. What matters here is that a token is stored only encrypted,
// only for the right tenant, and that one tenant's routes can never read another tenant's rows.

import { afterEach, describe, expect, it, vi } from "vitest";
import { handleHosted } from "../src/routes/hosted";
import { pollIntervalSeconds } from "../src/tenant/do";
import { createTenant, getTenant, patchTenant } from "../src/tenant/registry";
import { TOKEN_REJECTED_REASON } from "../src/tenant/runner";
import { makeHostedEnv } from "./helpers/hostedEnv";
import type { HostedEnv } from "../src/types";

const ORIGIN = "https://chatmany.test";
const REDIRECT = "https://publikhq.test/api/chatmany/callback";
const LONG_TOKEN = "IGAA-long-lived-token-plaintext";

function campaign(id: string) {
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

async function call(
  env: HostedEnv,
  ctx: ExecutionContext,
  method: string,
  path: string,
  body?: unknown,
  token: string | null = "admin-token",
): Promise<Response> {
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = new Request(`${ORIGIN}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const res = await handleHosted(env, req, new URL(req.url), ctx);
  if (!res) throw new Error("route not handled");
  return res;
}

interface FakeInstagram {
  accountType?: string;
  userId?: string;
  longExchange?: { status: number; body: unknown };
}

/** Stand in for Instagram's three connect calls plus the media read. Records every URL hit. */
function fakeInstagram(opts: FakeInstagram = {}): string[] {
  const hits: string[] = [];
  const reply = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
    hits.push(`${u.origin}${u.pathname}`);
    if (u.hostname === "api.instagram.com" && u.pathname === "/oauth/access_token") {
      return reply({ access_token: "short-token", user_id: opts.userId ?? "111", permissions: ["instagram_business_basic"] });
    }
    if (u.hostname === "graph.instagram.com" && u.pathname === "/access_token") {
      if (opts.longExchange) return reply(opts.longExchange.body, opts.longExchange.status);
      return reply({ access_token: LONG_TOKEN, token_type: "bearer", expires_in: 5_184_000 });
    }
    if (u.hostname === "graph.instagram.com" && u.pathname.endsWith("/me")) {
      return reply({
        user_id: opts.userId ?? "111",
        username: "creator",
        account_type: opts.accountType ?? "BUSINESS",
        profile_picture_url: "https://cdn.test/p.jpg",
      });
    }
    if (u.hostname === "graph.instagram.com" && u.pathname.endsWith("/me/media")) {
      return reply({ data: [{ id: "media-1", caption: "hello" }] });
    }
    return reply({ error: { message: "unexpected call" } }, 500);
  });
  return hits;
}

afterEach(() => vi.unstubAllGlobals());

describe("the control plane stays behind the admin token", () => {
  it("refuses the new routes without it", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, {});
    for (const [method, path] of [
      ["GET", `/hosted/tenants?publik_user_id=u1`],
      ["GET", `/hosted/tenants/${tenant.tenant_id}/authorize-url?redirect_uri=${encodeURIComponent(REDIRECT)}&state=${"s".repeat(32)}`],
      ["POST", `/hosted/tenants/${tenant.tenant_id}/oauth`],
      ["GET", `/hosted/tenants/${tenant.tenant_id}/api/campaigns`],
    ] as const) {
      expect((await call(env, ctx, method, path, method === "POST" ? {} : undefined, null)).status).toBe(401);
      expect((await call(env, ctx, method, path, method === "POST" ? {} : undefined, "wrong")).status).toBe(401);
    }
  });
});

describe("POST /hosted/tenants for the shared publik app", () => {
  it("gives a publik user the tenant they already have instead of a second one", async () => {
    const { env, ctx } = makeHostedEnv();
    const ask = { publik_user_id: "user-a", meta_app_kind: "publik" };
    const first = (await (await call(env, ctx, "POST", "/hosted/tenants", ask)).json()) as { tenant: { tenant_id: string }; existing?: boolean };
    const again = (await (await call(env, ctx, "POST", "/hosted/tenants", ask)).json()) as { tenant: { tenant_id: string }; existing?: boolean };
    expect(first.existing).toBeUndefined();
    expect(again.existing).toBe(true);
    expect(again.tenant.tenant_id).toBe(first.tenant.tenant_id);

    const other = (await (await call(env, ctx, "POST", "/hosted/tenants", { ...ask, publik_user_id: "user-b" })).json()) as { tenant: { tenant_id: string } };
    expect(other.tenant.tenant_id).not.toBe(first.tenant.tenant_id);

    const list = (await (await call(env, ctx, "GET", "/hosted/tenants?publik_user_id=user-a")).json()) as { tenants: unknown[] };
    expect(list.tenants).toHaveLength(1);
  });

  it("still makes a new tenant each time for a creator's own app", async () => {
    const { env, ctx } = makeHostedEnv();
    const ask = { publik_user_id: "user-a", meta_app_kind: "creator" };
    const one = (await (await call(env, ctx, "POST", "/hosted/tenants", ask)).json()) as { tenant: { tenant_id: string } };
    const two = (await (await call(env, ctx, "POST", "/hosted/tenants", ask)).json()) as { tenant: { tenant_id: string } };
    expect(two.tenant.tenant_id).not.toBe(one.tenant.tenant_id);
  });
});

describe("GET /hosted/tenants?publik_user_id=", () => {
  it("returns only that publik user's tenant", async () => {
    const { env, ctx } = makeHostedEnv();
    const a = await createTenant(env, { publik_user_id: "user-a" });
    await createTenant(env, { publik_user_id: "user-b" });
    const res = await call(env, ctx, "GET", "/hosted/tenants?publik_user_id=user-a");
    const body = (await res.json()) as { tenants: Array<{ tenant_id: string }> };
    expect(body.tenants.map((t) => t.tenant_id)).toEqual([a.tenant.tenant_id]);
    const none = await call(env, ctx, "GET", "/hosted/tenants?publik_user_id=nobody");
    expect(((await none.json()) as { tenants: unknown[] }).tenants).toEqual([]);
  });
});

describe("GET /hosted/tenants/{id}/authorize-url", () => {
  it("builds Instagram's consent URL from the shared app", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    const state = "s".repeat(32);
    const res = await call(
      env,
      ctx,
      "GET",
      `/hosted/tenants/${tenant.tenant_id}/authorize-url?redirect_uri=${encodeURIComponent(REDIRECT)}&state=${state}`,
    );
    expect(res.status).toBe(200);
    const u = new URL(((await res.json()) as { url: string }).url);
    expect(u.origin + u.pathname).toBe("https://www.instagram.com/oauth/authorize");
    expect(u.searchParams.get("client_id")).toBe("app-1");
    expect(u.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(u.searchParams.get("state")).toBe(state);
    expect(u.searchParams.get("scope")).toContain("instagram_business_manage_messages");
    expect(u.toString()).not.toContain("secret-1");
  });

  it("fails closed without a shared app, a non-https redirect, or a short state", async () => {
    const bare = makeHostedEnv();
    const t0 = await createTenant(bare.env, {});
    const q = `redirect_uri=${encodeURIComponent(REDIRECT)}&state=${"s".repeat(32)}`;
    expect((await call(bare.env, bare.ctx, "GET", `/hosted/tenants/${t0.tenant.tenant_id}/authorize-url?${q}`)).status).toBe(503);

    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, {});
    const base = `/hosted/tenants/${tenant.tenant_id}/authorize-url`;
    expect((await call(env, ctx, "GET", `${base}?redirect_uri=http%3A%2F%2Fevil.test%2Fcb&state=${"s".repeat(32)}`)).status).toBe(400);
    expect((await call(env, ctx, "GET", `${base}?redirect_uri=${encodeURIComponent(REDIRECT)}&state=short`)).status).toBe(400);
  });
});

describe("GET /hosted/tenants?ig_user_id= (Meta's data-deletion callback)", () => {
  it("finds the tenant by the professional account id or by the Instagram-scoped id", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    await createTenant(env, { publik_user_id: "u2", meta_app_kind: "publik" });
    fakeInstagram({ userId: "178414" });
    await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: REDIRECT });

    const row = (await getTenant(env.DB, tenant.tenant_id))!;
    expect(row.ig_scoped_user_id).toBe("178414");
    const res = await call(env, ctx, "GET", "/hosted/tenants?ig_user_id=178414");
    const body = (await res.json()) as { tenants: Array<{ tenant_id: string; ig_scoped_user_id: string | null }> };
    expect(body.tenants.map((t) => t.tenant_id)).toEqual([tenant.tenant_id]);
    // publik checks the match itself, so the view carries both ids (and never a token).
    expect(body.tenants[0]!.ig_scoped_user_id).toBe("178414");
    expect(JSON.stringify(body)).not.toContain("encrypted");
    const none = await call(env, ctx, "GET", "/hosted/tenants?ig_user_id=999");
    expect(((await none.json()) as { tenants: unknown[] }).tenants).toEqual([]);
  });

  it("matches the scoped id even when it differs from the account id", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    await env.DB.prepare("UPDATE tenants SET ig_user_id = '1784', ig_scoped_user_id = '2650' WHERE tenant_id = ?").bind(tenant.tenant_id).run();
    for (const id of ["1784", "2650"]) {
      const body = (await (await call(env, ctx, "GET", `/hosted/tenants?ig_user_id=${id}`)).json()) as { tenants: Array<{ tenant_id: string }> };
      expect(body.tenants.map((t) => t.tenant_id), id).toEqual([tenant.tenant_id]);
    }
  });

  it("needs the admin token", async () => {
    const { env, ctx } = makeHostedEnv();
    const res = await call(env, ctx, "GET", "/hosted/tenants?ig_user_id=1784", undefined, null);
    expect(res.status).toBe(401);
  });
});

describe("DELETE /hosted/tenants/{id}", () => {
  it("lets the tenant's object report its last usage and forget its alarm, then erases the rows", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    const res = await call(env, ctx, "DELETE", `/hosted/tenants/${tenant.tenant_id}`);
    expect(res.status).toBe(200);
    expect(dispatches.map((d) => d.path)).toEqual(["/retire"]);
    expect(await getTenant(env.DB, tenant.tenant_id)).toBeNull();
  });
});

describe("POST /hosted/tenants/{id}/oauth", () => {
  it("stores the token encrypted for that tenant, marks it active and arms, without asking Meta for deliveries", async () => {
    const { env, ctx, dispatches } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik" });
    const hits = fakeInstagram();

    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc#_", redirect_uri: REDIRECT });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(LONG_TOKEN);
    expect(JSON.parse(text).tenant.username).toBe("creator");

    const row = (await getTenant(env.DB, tenant.tenant_id))!;
    expect(row.status).toBe("active");
    expect(row.ig_user_id).toBe("111");
    expect(row.meta_app_id).toBe("app-1");
    expect(row.meta_token_encrypted).toBeTruthy();
    expect(row.meta_token_encrypted).not.toContain(LONG_TOKEN);
    expect(row.meta_token_expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 50 * 86400);

    expect(hits[0]).toBe("https://api.instagram.com/oauth/access_token");
    // No /subscribe: the shared app has one callback URL and no ingress that routes to a tenant yet.
    expect(dispatches.map((d) => d.path)).toEqual(["/arm"]);
    expect(hits.some((h) => h.includes("subscribed_apps"))).toBe(false);
    expect(dispatches.every((d) => d.tenantId === tenant.tenant_id)).toBe(true);
  });

  it("refuses a personal account and leaves the tenant unconnected", async () => {
    const { env, ctx, dispatches } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1" });
    fakeInstagram({ accountType: "PERSONAL" });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: REDIRECT });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("personal_account");
    const row = (await getTenant(env.DB, tenant.tenant_id))!;
    expect(row.meta_token_encrypted).toBeNull();
    expect(row.status).toBe("connecting");
    expect(dispatches).toEqual([]);
  });

  it("refuses an Instagram account that another tenant already holds", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const a = await createTenant(env, { publik_user_id: "user-a" });
    const b = await createTenant(env, { publik_user_id: "user-b" });
    fakeInstagram({ userId: "777" });
    expect((await call(env, ctx, "POST", `/hosted/tenants/${a.tenant.tenant_id}/oauth`, { code: "c1", redirect_uri: REDIRECT })).status).toBe(200);
    const res = await call(env, ctx, "POST", `/hosted/tenants/${b.tenant.tenant_id}/oauth`, { code: "c2", redirect_uri: REDIRECT });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("account_connected_elsewhere");
    expect((await getTenant(env.DB, b.tenant.tenant_id))!.meta_token_encrypted).toBeNull();
    // The same creator reconnecting the same account is fine.
    expect((await call(env, ctx, "POST", `/hosted/tenants/${a.tenant.tenant_id}/oauth`, { code: "c3", redirect_uri: REDIRECT })).status).toBe(200);
  });

  it("names the pre-approval failure instead of blaming the creator", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, {});
    fakeInstagram({
      longExchange: { status: 400, body: { error: { message: "Unsupported request - method type: get", code: 100 } } },
    });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: REDIRECT });
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("app_not_approved_for_account");
  });

  it("needs a code and an https redirect", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, {});
    fakeInstagram();
    expect((await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { redirect_uri: REDIRECT })).status).toBe(400);
    expect((await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: "http://x.test/cb" })).status).toBe(400);
  });
});

describe("/hosted/tenants/{id}/api/* is bound to one tenant", () => {
  it("reports not connected before the creator connects", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    const res = await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/status`);
    expect(await res.json()).toEqual({ connected: false });
    expect((await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/media`)).status).toBe(400);
  });

  it("shows the profile and media of the connected account", async () => {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1" });
    fakeInstagram();
    await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: REDIRECT });
    const status = (await (await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/status`)).json()) as Record<string, unknown>;
    expect(status).toMatchObject({
      connected: true,
      username: "creator",
      account_type: "BUSINESS",
      profile_picture_url: "https://cdn.test/p.jpg",
      ig_user_id: "111",
      token_expired: false,
    });
    expect(JSON.stringify(status)).not.toContain(LONG_TOKEN);
    const media = (await (await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/media`)).json()) as { media: Array<{ id: string }> };
    expect(media.media[0]!.id).toBe("media-1");
  });

  it("keeps one tenant's automations, numbers and contacts away from another", async () => {
    const { env, ctx, dispatches, settled } = makeHostedEnv();
    const a = (await createTenant(env, { publik_user_id: "user-a" })).tenant.tenant_id;
    const b = (await createTenant(env, { publik_user_id: "user-b" })).tenant.tenant_id;

    const saved = await call(env, ctx, "POST", `/hosted/tenants/${a}/api/campaigns`, { campaign: campaign("a-only"), active: true });
    expect(saved.status).toBe(200);
    await settled();
    expect(dispatches.map((d) => `${d.tenantId}${d.path}`)).toEqual([`${a}/kick`]);

    const listA = (await (await call(env, ctx, "GET", `/hosted/tenants/${a}/api/campaigns`)).json()) as { campaigns: Array<{ campaign_id: string; active: boolean }> };
    const listB = (await (await call(env, ctx, "GET", `/hosted/tenants/${b}/api/campaigns`)).json()) as { campaigns: unknown[] };
    expect(listA.campaigns.map((c) => c.campaign_id)).toEqual(["a-only"]);
    expect(listA.campaigns[0]!.active).toBe(true);
    expect(listB.campaigns).toEqual([]);

    // B cannot pause or delete A's automation by naming its id.
    await call(env, ctx, "POST", `/hosted/tenants/${b}/api/campaigns/status`, { campaign_id: "a-only", active: false });
    await call(env, ctx, "POST", `/hosted/tenants/${b}/api/campaigns/delete`, { campaign_id: "a-only" });
    const after = (await (await call(env, ctx, "GET", `/hosted/tenants/${a}/api/campaigns`)).json()) as { campaigns: Array<{ campaign_id: string; active: boolean }> };
    expect(after.campaigns).toHaveLength(1);
    expect(after.campaigns[0]!.active).toBe(true);

    const dashB = (await (await call(env, ctx, "GET", `/hosted/tenants/${b}/api/dashboard`)).json()) as { cards: { comments: number } };
    expect(dashB.cards.comments).toBe(0);
    expect(((await (await call(env, ctx, "GET", `/hosted/tenants/${b}/api/contacts`)).json()) as { contacts: unknown[] }).contacts).toEqual([]);
  });

  it("rejects an invalid automation and an unknown path", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    const bad = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/api/campaigns`, { campaign: { campaign_id: "x" } });
    expect(bad.status).toBe(400);
    expect((await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/nope`)).status).toBe(404);
    expect((await call(env, ctx, "GET", `/hosted/tenants/t_missing/api/campaigns`)).status).toBe(404);
  });
});

describe("GET /hosted/tenants/{id}/api/status when Instagram ended the token early", () => {
  async function connected() {
    const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
    const { tenant } = await createTenant(env, { publik_user_id: "u1" });
    fakeInstagram();
    await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/oauth`, { code: "abc", redirect_uri: REDIRECT });
    const status = async () =>
      (await (await call(env, ctx, "GET", `/hosted/tenants/${tenant.tenant_id}/api/status`)).json()) as Record<string, unknown>;
    return { env, tenant, status };
  }

  it("says token_expired when the live profile read answers code 190", async () => {
    const { status } = await connected();
    expect(await status()).toMatchObject({ connected: true, token_expired: false });
    vi.stubGlobal("fetch", async () =>
      new Response(
        JSON.stringify({ error: { message: "Error validating access token: The session has been invalidated", type: "OAuthException", code: 190, error_subcode: 460 } }),
        { status: 400, headers: { "content-type": "application/json" } },
      ),
    );
    // Still "connected" (the creator sees their account and the button to connect again), with
    // the stored name, and a token date that is weeks away.
    const s = await status();
    expect(s).toMatchObject({ connected: true, username: "creator", token_expired: true });
    expect(s.expires_in_days as number).toBeGreaterThan(30);
  });

  it("says token_expired when the poller marked the tenant, even if this profile read fails another way", async () => {
    const { env, tenant, status } = await connected();
    await patchTenant(env.DB, tenant.tenant_id, { status: "paused_meta", paused_reason: TOKEN_REJECTED_REASON });
    vi.stubGlobal("fetch", async () => new Response("bad gateway", { status: 502 }));
    expect(await status()).toMatchObject({ connected: true, token_expired: true, status: "paused_meta" });
  });

  it("does not say token_expired for another failure or for a pause by publik", async () => {
    const { env, tenant, status } = await connected();
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ error: { message: "An unknown error has occurred.", code: 1 } }), { status: 500 }));
    expect(await status()).toMatchObject({ connected: true, token_expired: false });
    await patchTenant(env.DB, tenant.tenant_id, { status: "paused_meta", paused_reason: "paused by publik" });
    expect(await status()).toMatchObject({ connected: true, token_expired: false });
  });
});

describe("poll cadence", () => {
  it("defaults to 90 seconds and never goes below the floor", () => {
    expect(pollIntervalSeconds({})).toBe(90);
    expect(pollIntervalSeconds({ HOSTED_POLL_INTERVAL_SECONDS: "junk" })).toBe(90);
    expect(pollIntervalSeconds({ HOSTED_POLL_INTERVAL_SECONDS: "15" })).toBe(15);
    expect(pollIntervalSeconds({ HOSTED_POLL_INTERVAL_SECONDS: "1" })).toBe(10);
  });
});

describe("POST /hosted/tenants/{id}/token (the creator's own Meta app)", () => {
  const PASTED = "IGAAown-app-token-0123456789abcdefghij";

  /** Instagram for a pasted token: /me, then one read of the inbox. */
  function fakeOwnApp(opts: { me?: { status: number; body: unknown }; inbox?: { status: number; body: unknown }; accountType?: string; userId?: string } = {}): string[] {
    const hits: string[] = [];
    const reply = (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url);
      hits.push(`${u.origin}${u.pathname}`);
      if (u.pathname.endsWith("/me")) {
        if (opts.me) return reply(opts.me.body, opts.me.status);
        return reply({ user_id: opts.userId ?? "222", username: "ownapp", account_type: opts.accountType ?? "MEDIA_CREATOR" });
      }
      if (u.pathname.endsWith("/conversations")) {
        if (opts.inbox) return reply(opts.inbox.body, opts.inbox.status);
        return reply({ data: [] });
      }
      return reply({ error: { message: "unexpected call" } }, 500);
    });
    return hits;
  }

  it("needs the admin token", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    expect((await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED }, null)).status).toBe(401);
  });

  it("works with no shared app: checks the token, stores it encrypted, marks the tenant active and arms", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    const { tenant } = await createTenant(env, { publik_user_id: "u1", meta_app_kind: "publik", meta_app_id: "app-1" });
    const hits = fakeOwnApp();

    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: `  ${PASTED}\n` });
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(PASTED);
    expect(JSON.parse(text)).toMatchObject({ ok: true, tenant: { username: "ownapp", status: "active" } });

    const row = (await getTenant(env.DB, tenant.tenant_id))!;
    expect(row.status).toBe("active");
    expect(row.ig_user_id).toBe("222");
    expect(row.meta_app_id).toBeNull();
    expect(row.meta_token_encrypted).toBeTruthy();
    expect(row.meta_token_encrypted).not.toContain(PASTED);
    expect(row.meta_token_expires_at).toBeGreaterThan(Math.floor(Date.now() / 1000) + 50 * 86400);

    expect(hits.some((h) => h.includes("oauth"))).toBe(false);
    expect(hits.some((h) => h.includes("subscribed_apps"))).toBe(false);
    expect(dispatches.map((d) => d.path)).toEqual(["/arm"]);
  });

  it("refuses text that is not a token without asking Instagram", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    const hits = fakeOwnApp();
    for (const bad of [undefined, "", "short", "has spaces in the middle of the token text", 42, "x".repeat(1025)]) {
      const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: bad });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("bad_token");
    }
    expect(hits).toEqual([]);
    expect(dispatches).toEqual([]);
  });

  it("says bad_token when Instagram refuses the token, and never repeats the token", async () => {
    const { env, ctx, dispatches } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    fakeOwnApp({ me: { status: 400, body: { error: { message: `Invalid OAuth access token ${PASTED}`, code: 190 } } } });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(JSON.parse(text).error).toBe("bad_token");
    expect(text).not.toContain(PASTED);
    expect((await getTenant(env.DB, tenant.tenant_id))!.meta_token_encrypted).toBeNull();
    expect(dispatches).toEqual([]);
  });

  it("says instagram_unreachable when Instagram is down", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    fakeOwnApp({ me: { status: 503, body: { error: { message: "down" } } } });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED });
    expect(res.status).toBe(502);
    expect(((await res.json()) as { error: string }).error).toBe("instagram_unreachable");
  });

  it("refuses a personal account", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    fakeOwnApp({ accountType: "PERSONAL" });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("personal_account");
    expect((await getTenant(env.DB, tenant.tenant_id))!.status).toBe("connecting");
  });

  it("refuses an account another tenant holds", async () => {
    const { env, ctx } = makeHostedEnv();
    const a = (await createTenant(env, { publik_user_id: "ua" })).tenant;
    const b = (await createTenant(env, { publik_user_id: "ub" })).tenant;
    fakeOwnApp();
    expect((await call(env, ctx, "POST", `/hosted/tenants/${a.tenant_id}/token`, { access_token: PASTED })).status).toBe(200);
    const res = await call(env, ctx, "POST", `/hosted/tenants/${b.tenant_id}/token`, { access_token: PASTED });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toBe("account_connected_elsewhere");
    // The same tenant may paste a new token for the same account.
    expect((await call(env, ctx, "POST", `/hosted/tenants/${a.tenant_id}/token`, { access_token: PASTED })).status).toBe(200);
  });

  it("refuses a token that cannot read messages, and lets other inbox answers pass", async () => {
    const { env, ctx } = makeHostedEnv();
    const { tenant } = await createTenant(env, {});
    fakeOwnApp({ inbox: { status: 403, body: { error: { message: "(#10) Application does not have permission for this action", code: 10 } } } });
    const res = await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED });
    expect(res.status).toBe(400);
    expect(((await res.json()) as { error: string }).error).toBe("missing_permission");
    expect((await getTenant(env.DB, tenant.tenant_id))!.meta_token_encrypted).toBeNull();

    fakeOwnApp({ inbox: { status: 500, body: { error: { message: "try later" } } } });
    expect((await call(env, ctx, "POST", `/hosted/tenants/${tenant.tenant_id}/token`, { access_token: PASTED })).status).toBe(200);
  });
});
