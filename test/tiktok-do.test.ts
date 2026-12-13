// The tenant's Durable Object with TikTok: a TikTok-only tenant gets a TikTok job and no Instagram
// job, the TikTok poll has its own due time and never moves the Instagram one, and the
// Instagram-only disconnect forgets only what the Instagram runner keeps.

import { afterEach, describe, expect, it, vi } from "vitest";
import { TenantDO } from "../src/tenant/do";
import { createTenant, patchTenant } from "../src/tenant/registry";
import { TikTokDb, sealTikTokSecret } from "../src/tenant/tiktokDb";
import { TT_KEYS } from "../src/tenant/tiktokRunner";
import type { HostedEnv } from "../src/types";
import { makeHostedEnv } from "./helpers/hostedEnv";
import { FakeStorage } from "./helpers/fakeStorage";
import { fakeTikTokServer } from "./helpers/fakeTikTokServer";

afterEach(() => vi.unstubAllGlobals());

/** FakeStorage plus the few DurableObjectStorage calls the object makes. */
class ObjectStorage extends FakeStorage {
  override async delete(key: string | string[]): Promise<boolean> {
    if (Array.isArray(key)) {
      for (const k of key) this.map.delete(k);
      return true;
    }
    return this.map.delete(key);
  }
  async list(opts: { prefix?: string } = {}): Promise<Map<string, unknown>> {
    return new Map([...this.map].filter(([k]) => k.startsWith(opts.prefix ?? "")));
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }
  async deleteAll(): Promise<void> {
    this.map.clear();
  }
}

function objectFor(env: HostedEnv) {
  const storage = new ObjectStorage();
  const obj = new TenantDO({ storage } as unknown as DurableObjectState, env);
  const send = async (tenantId: string, path: string) => (await obj.fetch(new Request(`https://tenant.internal${path}?tenant=${tenantId}`, { method: "POST", body: "{}" }))).json();
  return { storage, obj, send };
}

async function connectTikTok(env: HostedEnv, tenantId: string): Promise<void> {
  const t = Math.floor(Date.now() / 1000);
  await new TikTokDb(env.DB, tenantId).saveAccount({
    tiktok_user_id: "creator",
    username: "creator",
    display_name: "Creator",
    is_business_account: false,
    access_token_enc: await sealTikTokSecret(env, tenantId, "access", "tt-access"),
    refresh_token_enc: await sealTikTokSecret(env, tenantId, "refresh", "tt-refresh"),
    access_expires_at: t + 86400,
    refresh_expires_at: t + 365 * 86400,
    scope: null,
  });
  await new TikTokDb(env.DB, tenantId).upsertCampaign({
    campaign_id: "tk",
    platform: "tiktok",
    media_id: "v1",
    keywords: ["link"],
    exclude: [],
    public_reply: { enabled: true, texts: ["Sent!"] },
    since: t - 3600,
  });
}

const IG_JOBS = ["next:poll", "next:sweep", "next:usage", "next:refresh"];

describe("a TikTok-only tenant in its object", () => {
  it("gets a TikTok job and no Instagram job, and its alarm answers a comment", async () => {
    const { env } = makeHostedEnv({ TIKTOK_CLIENT_ID: "client" });
    const id = (await createTenant(env, {})).tenant.tenant_id; // Instagram never connected
    await connectTikTok(env, id);
    const server = fakeTikTokServer();
    const now = Math.floor(Date.now() / 1000);
    server.data.account_user_comment_list_get = {
      comments: [{ comment_id: "c1", video_id: "v1", text: "link pls", create_time: String(now - 30), username: "fan", user_id: "f".repeat(64), owner: false, status: "PUBLIC" }],
      cursor: 1,
      has_more: false,
    };
    const { storage, obj, send } = objectFor(env);

    await send(id, "/tiktok/connected");
    expect(storage.map.has("next:tiktok")).toBe(true);
    for (const k of IG_JOBS) expect(storage.map.has(k), k).toBe(false);
    expect(storage.alarmAt).not.toBeNull();

    await obj.alarm();
    expect(server.calls.map((c) => c.tool)).toEqual(["account_user_comment_list_get", "account_user_comment_reply_create"]);
    expect(server.calls[1]!.args).toEqual({ video_id: "v1", comment_id: "c1", text: "Sent!" });
    const next = storage.map.get("next:tiktok") as number;
    expect(next).toBeGreaterThanOrEqual(now + 30);
    for (const k of IG_JOBS) expect(storage.map.has(k), k).toBe(false);
    expect(storage.alarmAt).toBe(next * 1000);
  });

  it("keeps the slow cadence when the cron restarts it every minute", async () => {
    const { env } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const { storage, send } = objectFor(env);
    const later = Math.floor(Date.now() / 1000) + 300;
    await storage.put("next:tiktok", later);
    await send(id, "/tiktok/arm");
    expect(storage.map.get("next:tiktok")).toBe(later);
    await send(id, "/tiktok/kick");
    expect(storage.map.get("next:tiktok")).toBeLessThan(later);
  });

  it("stops the TikTok job when the account needs a reconnect, and forgets it when it is gone", async () => {
    const { env } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await connectTikTok(env, id);
    await new TikTokDb(env.DB, id).patchAccount({ status: "needs_reconnect" });
    const { storage, obj, send } = objectFor(env);
    await send(id, "/tiktok/kick");
    await obj.alarm();
    expect(storage.map.has("next:tiktok")).toBe(false);
    expect(storage.alarmAt).toBeNull();

    await new TikTokDb(env.DB, id).eraseAll();
    await storage.put(TT_KEYS.watermarks, { v1: 1 });
    await send(id, "/tiktok/kick");
    await obj.alarm();
    expect(storage.map.has("next:tiktok")).toBe(false);
    expect(storage.map.has(TT_KEYS.watermarks)).toBe(false);
  });
});

describe("an Instagram tenant's object", () => {
  it("runs the TikTok job without moving the Instagram poll", async () => {
    const { env } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    await patchTenant(env.DB, id, { status: "active" });
    await connectTikTok(env, id);
    const server = fakeTikTokServer();
    const { storage, obj } = objectFor(env);
    await storage.put("tenant_id", id);
    const t = Math.floor(Date.now() / 1000);
    for (const [k, v] of [["next:poll", t + 40], ["next:sweep", t + 900], ["next:usage", t + 50], ["next:refresh", t + 80000], ["next:tiktok", t - 1]] as const) {
      await storage.put(k, v);
    }
    await obj.alarm();
    expect(server.calls.map((c) => c.tool)).toEqual(["account_user_comment_list_get"]);
    expect(storage.map.get("next:poll")).toBe(t + 40);
    expect(storage.map.get("next:usage")).toBe(t + 50);
    // The alarm wakes for whichever comes first: the TikTok poll (30 s) or the Instagram one.
    const tiktokNext = storage.map.get("next:tiktok") as number;
    expect(storage.alarmAt).toBe(Math.min(tiktokNext, t + 40) * 1000);
  });

  it("makes the Instagram jobs on /arm exactly as before", async () => {
    const { env } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const { storage, send } = objectFor(env);
    await send(id, "/arm");
    for (const k of IG_JOBS) expect(storage.map.has(k), k).toBe(true);
    expect(storage.map.has("next:tiktok")).toBe(false);
  });

  it("forgets only the Instagram runner's state on the Instagram-only disconnect", async () => {
    const { env } = makeHostedEnv();
    const id = (await createTenant(env, {})).tenant.tenant_id;
    const { storage, send } = objectFor(env);
    const t = Math.floor(Date.now() / 1000);
    const keep = { "next:tiktok": t + 30, [TT_KEYS.watermarks]: { v1: 1 }, "usage:queue": [{ idempotency_key: "k", units: [] }], "balance:state": "ok", tenant_id: id };
    const drop = {
      "next:poll": t + 10,
      "next:sweep": t + 10,
      "next:usage": t + 10,
      "next:refresh": t + 10,
      rate_limited_until: t,
      paused_credit: true,
      media_hot: {},
      msg_poll_cursor: t,
      "sweep_cursor:m1": "abc",
      "sweep_cursor:m2": "",
    };
    for (const [k, v] of Object.entries({ ...keep, ...drop })) await storage.put(k, v);
    expect(await send(id, "/instagram/forget")).toEqual({ ok: true, flushed: false });
    for (const k of Object.keys(drop)) expect(storage.map.has(k), k).toBe(false);
    for (const k of Object.keys(keep)) expect(storage.map.has(k), k).toBe(true);
    expect(storage.alarmAt).toBe((t + 30) * 1000);
  });
});
