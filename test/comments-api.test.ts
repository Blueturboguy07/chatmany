// The creator's comment list (read, reply, hide, unhide, delete): live from Instagram, with the
// tenant's own token, and never stored.
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleHosted } from "../src/routes/hosted";
import { createTenant, patchTenant, saveTenantToken } from "../src/tenant/registry";
import { makeHostedEnv } from "./helpers/hostedEnv";

type Hit = { method: string; path: string; token: string | null; body: unknown };

function instagram(answer: (h: Hit) => { status?: number; body: unknown }): Hit[] {
  const hits: Hit[] = [];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit = {}) => {
    const u = new URL(input);
    const hit = { method: init.method ?? "GET", path: u.pathname, token: u.searchParams.get("access_token"), body: init.body ? JSON.parse(String(init.body)) : undefined };
    hits.push(hit);
    const a = answer(hit);
    return new Response(JSON.stringify(a.body), { status: a.status ?? 200 });
  });
  return hits;
}

async function setup(connected = true) {
  const { env, ctx } = makeHostedEnv({ APP_ID: "app-1", APP_SECRET: "secret-1" });
  const { tenant } = await createTenant(env, { publik_user_id: "u1" });
  if (connected) {
    await saveTenantToken(env, tenant.tenant_id, "tenant-one-token", Math.floor(Date.now() / 1000) + 86400);
    await patchTenant(env.DB, tenant.tenant_id, { ig_user_id: "111", username: "creator", status: "active" });
  }
  const call = async (method: string, path: string, body?: unknown, admin = "admin-token") => {
    const req = new Request(`https://c.test/hosted/tenants/${tenant.tenant_id}/api${path}`, {
      method, headers: { authorization: `Bearer ${admin}`, "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined,
    });
    const res = (await handleHosted(env, req, new URL(req.url), ctx))!;
    return { status: res.status, body: (await res.json()) as Record<string, any> };
  };
  return { env, call };
}

afterEach(() => vi.unstubAllGlobals());

describe("GET /api/comments", () => {
  it("lists comments with replies, and marks hidden ones and the creator's own", async () => {
    const { call } = await setup();
    const hits = instagram(() => ({ body: { data: [
      { id: "10", text: "LINK", username: "fan", from: { id: "9", username: "fan" }, hidden: true,
        replies: { data: [{ id: "11", text: "Sent!", username: "creator", from: { id: "111" } }] } },
      { id: "12", text: "nice" },
    ] } }));
    const res = await call("GET", "/comments?media_id=555");
    expect(res.status).toBe(200);
    expect(res.body.comments[0]).toMatchObject({ id: "10", username: "fan", hidden: true, own: false });
    expect(res.body.comments[0].replies[0]).toMatchObject({ id: "11", own: true, hidden: false });
    expect(res.body.comments[1]).toMatchObject({ username: null, own: false, replies: [] });
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatchObject({ method: "GET", token: "tenant-one-token" });
    expect(hits[0]!.path).toMatch(/\/555\/comments$/);
  });

  it("shows a reply once, under its comment and with its author, when Instagram also lists it by itself", async () => {
    const { call } = await setup();
    instagram(() => ({ body: { data: [
      { id: "11", text: "Sent!", username: "creator", from: { id: "111", username: "creator" } },
      { id: "10", text: "LINK", username: "fan", from: { id: "9", username: "fan" }, replies: { data: [{ id: "11", text: "Sent!" }] } },
    ] } }));
    const { comments } = (await call("GET", "/comments?media_id=555")).body;
    expect(comments.map((c: { id: string }) => c.id)).toEqual(["10"]);
    expect(comments[0].replies).toHaveLength(1);
    expect(comments[0].replies[0]).toMatchObject({ id: "11", username: "creator", own: true });
  });

  it("refuses a missing or odd post id without asking Instagram", async () => {
    const { call } = await setup();
    const hits = instagram(() => ({ body: {} }));
    for (const q of ["", "?media_id=", "?media_id=me%2Fmedia", "?media_id=../1"]) expect((await call("GET", `/comments${q}`)).status).toBe(400);
    expect(hits).toHaveLength(0);
  });
});

describe("POST /api/comments/action", () => {
  it("sends each action as the one Graph call it stands for", async () => {
    const { call } = await setup();
    const hits = instagram(() => ({ body: { id: "77", success: true } }));
    expect((await call("POST", "/comments/action", { action: "reply", comment_id: "10", text: " Thanks! " })).body).toEqual({ ok: true, id: "77" });
    for (const action of ["hide", "unhide", "delete"]) expect((await call("POST", "/comments/action", { action, comment_id: "10" })).body).toEqual({ ok: true });
    expect(hits.map((h) => [h.method, h.path.replace(/^\/v[\d.]+/, ""), h.body])).toEqual([
      ["POST", "/10/replies", { message: "Thanks!" }],
      ["POST", "/10", { hide: true }],
      ["POST", "/10", { hide: false }],
      ["DELETE", "/10", undefined],
    ]);
  });

  it("refuses bad input, no connection and a wrong admin token before any Graph call", async () => {
    const { call } = await setup();
    const off = await setup(false);
    const hits = instagram(() => ({ body: {} }));
    for (const b of [{ action: "like", comment_id: "1" }, { action: "hide", comment_id: "1/replies" }, { action: "hide" }, { action: "reply", comment_id: "1", text: "  " }, { action: "reply", comment_id: "1", text: "x".repeat(301) }]) {
      expect((await call("POST", "/comments/action", b)).status).toBe(400);
    }
    expect((await off.call("POST", "/comments/action", { action: "hide", comment_id: "1" })).body.error).toBe("not connected");
    expect((await call("POST", "/comments/action", { action: "hide", comment_id: "1" }, "wrong")).status).toBe(401);
    expect(hits).toHaveLength(0);
  });

  it("names Instagram's refusals and never repeats its text or the token", async () => {
    const { call } = await setup();
    const cases: Array<[number, number, string, number]> = [[400, 190, "comment_reconnect", 400], [400, 368, "comment_rate_limit", 400], [400, 100, "comment_refused", 400], [500, 2, "instagram_unreachable", 502]];
    for (const [status, code, error, out] of cases) {
      instagram(() => ({ status, body: { error: { message: "secret detail", code } } }));
      expect(await call("POST", "/comments/action", { action: "delete", comment_id: "10" })).toEqual({ status: out, body: { error } });
    }
  });
});
