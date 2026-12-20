// The probe (src/probe): wakes a tenant's object only when Instagram has something it has not handled.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TenantDb } from "../src/tenant/db";
import type { IgComment, IgConversation } from "../src/api/client";
import { InstagramApiError } from "../src/api/client";
import {
  PROBE_BACKUP_POLL_SECONDS,
  PROBE_COLD_PER_ROUND,
  PROBE_PAUSE_SECONDS,
  PROBE_REWAKE_SECONDS,
  probeCovers,
  probeMode,
  probeTenant,
} from "../src/probe/probe";
import { probeRound, runProbeRounds, startProbeMinute } from "../src/probe/schedule";
import { pollFloorSeconds, resetPollFloorCache, setPollFloorSeconds } from "../src/probe/ops";
import { createTenant, patchTenant } from "../src/tenant/registry";
import { encryptSecret } from "../src/tenant/crypto";
import type { Campaign } from "../src/types";
import { makeTestDb } from "./helpers/fakeD1";
import { makeHostedEnv } from "./helpers/hostedEnv";

const ME = "17840000000000001";
const T0 = 1_766_000_000; // a fixed "now"

function campaign(id: string, media: string): Campaign {
  return {
    campaign_id: id,
    media_id: media,
    name: id,
    keywords: ["link"],
    exclude: [],
    deliver_in_opening: true,
    reward: { type: "link", value: "https://publikhq.com/x" },
    copy: { opening: "tap", delivery: "here you go {reward}" },
  } as Campaign;
}

function iso(unix: number): string {
  return new Date(unix * 1000).toISOString().replace(/\.\d{3}Z$/, "+0000");
}

class ProbeFake {
  comments: Record<string, IgComment[]> = {};
  convos: IgConversation[] = [];
  reads: string[] = [];
  failComments: Error | null = null;
  async getCommentsPage(mediaId: string): Promise<{ comments: IgComment[] }> {
    this.reads.push(mediaId);
    if (this.failComments) throw this.failComments;
    return { comments: this.comments[mediaId] ?? [] };
  }
  async getConversations(): Promise<IgConversation[]> {
    this.reads.push("convos");
    return this.convos;
  }
}

let db: TenantDb;
let client: ProbeFake;
let t: number;
const run = () => probeTenant({ db, client, igUserId: ME, now: () => t });

beforeEach(() => {
  db = new TenantDb(makeTestDb(), "t_probe");
  client = new ProbeFake();
  t = T0;
});

describe("probeTenant", () => {
  it("does not read Instagram when no automation is on", async () => {
    expect(await run()).toEqual({ wake: false, reason: "idle", reads: 0 });
    expect(client.reads).toEqual([]);
  });

  it("wakes for a new comment and not for a handled one", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.comments.m1 = [{ id: "k1", text: "link", timestamp: iso(T0 - 5), from: { id: "fan1" } }];
    expect((await run()).wake).toBe(true);

    await db.markCommentProcessed("k1", "fan1", "c1");
    t += PROBE_REWAKE_SECONDS + 1;
    expect(await run()).toMatchObject({ wake: false, reason: "nothing_new" });
  });

  it("ignores the account's own comments and comments older than the actionable window", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.comments.m1 = [
      { id: "own", text: "thanks!", timestamp: iso(T0 - 5), from: { id: ME } },
      { id: "old", text: "link", timestamp: iso(T0 - 8 * 86400), from: { id: "fan1" } },
    ];
    expect(await run()).toMatchObject({ wake: false, reason: "nothing_new" });
  });

  it("does not wake every round for the same backlog, but does after the rewake gap", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.comments.m1 = [{ id: "k1", text: "link", timestamp: iso(T0 - 5), from: { id: "fan1" } }];
    expect((await run()).reason).toBe("comments");
    t += 15;
    expect(await run()).toMatchObject({ wake: false, reason: "same_backlog" });
    // A new comment changes the backlog: wake at once.
    client.comments.m1.push({ id: "k2", text: "link", timestamp: iso(t - 1), from: { id: "fan2" } });
    expect((await run()).reason).toBe("comments");
    t += PROBE_REWAKE_SECONDS;
    expect((await run()).reason).toBe("comments");
  });

  it("sets the DM mark on the first read, then wakes for a newer inbound DM only", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.convos = [{ id: "cv1", messages: { data: [{ from: { id: "fan1" }, created_time: iso(T0 - 100) }] } }];
    expect((await run()).wake).toBe(false);

    // Our own reply is newer but is not inbound.
    client.convos[0]!.messages!.data!.unshift({ from: { id: ME }, created_time: iso(T0 - 10) });
    expect((await run()).wake).toBe(false);

    client.convos.push({ id: "cv2", messages: { data: [{ from: { id: "fan2" }, created_time: iso(T0 - 1) }] } });
    expect(await run()).toMatchObject({ wake: true, reason: "messages" });
    expect((await run()).wake).toBe(false);
  });

  it("reads hot posts every round and turns through the cold ones", async () => {
    const media = ["m1", "m2", "m3", "m4", "m5", "m6", "m7"];
    for (const [i, m] of media.entries()) await db.upsertCampaign(campaign(`c${i}`, m), true);
    const commentReads = () => client.reads.filter((r) => r !== "convos");

    await run();
    const first = commentReads();
    expect(first).toHaveLength(PROBE_COLD_PER_ROUND);
    client.reads = [];
    await run();
    const second = commentReads();
    expect(second).toHaveLength(PROBE_COLD_PER_ROUND);
    expect(second.some((m) => first.includes(m))).toBe(false);

    // A new comment on m7 makes it hot: it is read every round from then on.
    client.comments.m7 = [{ id: "k7", text: "link", timestamp: iso(T0 - 1), from: { id: "fan" } }];
    for (let i = 0; i < 3; i++) {
      client.reads = [];
      await run();
    }
    for (let i = 0; i < 3; i++) {
      client.reads = [];
      t += 20;
      await run();
      expect(commentReads()).toContain("m7");
    }
  });

  it("stops reading for a while after a rate limit or a high usage header", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.failComments = new InstagramApiError("(#613) Calls to this api have exceeded the rate limit", 400, 613);
    expect(await run()).toMatchObject({ wake: false, reason: "rate_limited" });
    client.failComments = null;
    client.reads = [];
    t += PROBE_PAUSE_SECONDS - 1;
    expect(await run()).toMatchObject({ wake: false, reason: "paused", reads: 0 });
    expect(client.reads).toEqual([]);
    t += 2;
    expect((await run()).reason).toBe("nothing_new");

    (client as ProbeFake & { lastUsage?: string }).lastUsage = '{"call_count":85,"total_time":10}';
    await run();
    t += 15;
    expect((await run()).reason).toBe("paused");
  });

  it("does not wake on a read error or a rejected token", async () => {
    await db.upsertCampaign(campaign("c1", "m1"), true);
    client.failComments = new Error("network");
    expect(await run()).toMatchObject({ wake: false, reason: "error" });
    client.failComments = new InstagramApiError("Error validating access token", 401, 190);
    expect(await run()).toMatchObject({ wake: false, reason: "token_rejected" });
  });
});

describe("probe settings", () => {
  it("reads the mode and the rollout list", () => {
    expect(probeMode({})).toBe("off");
    expect(probeMode({ PROBE_MODE: "Shadow" })).toBe("shadow");
    expect(probeMode({ PROBE_MODE: "on" })).toBe("on");
    expect(probeMode({ PROBE_MODE: "yes" })).toBe("off");
    expect(probeCovers({}, "t_a")).toBe(true);
    expect(probeCovers({ PROBE_TENANTS: "t_a, t_b" }, "t_b")).toBe(true);
    expect(probeCovers({ PROBE_TENANTS: "t_a" }, "t_b")).toBe(false);
    expect(PROBE_BACKUP_POLL_SECONDS).toBeGreaterThan(60);
  });
});

describe("poll floor (emergency brake)", () => {
  beforeEach(() => resetPollFloorCache());

  it("stores, clamps and clears the floor", async () => {
    const d1 = makeTestDb();
    expect(await pollFloorSeconds(d1)).toBe(0);
    expect(await setPollFloorSeconds(d1, 60)).toBe(60);
    resetPollFloorCache();
    expect(await pollFloorSeconds(d1)).toBe(60);
    expect(await setPollFloorSeconds(d1, 99999)).toBe(3600);
    expect(await setPollFloorSeconds(d1, -5)).toBe(0);
    resetPollFloorCache();
    expect(await pollFloorSeconds(d1)).toBe(0);
  });

  it("is set through the admin route only", async () => {
    const { handleHosted } = await import("../src/routes/hosted");
    const { env, ctx } = makeHostedEnv();
    const call = (auth: string, body?: unknown) => {
      const req = new Request("https://chatmany.test/hosted/ops/poll-floor", {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      return handleHosted(env, req, new URL(req.url), ctx);
    };
    expect((await call("wrong", { seconds: 60 }))!.status).toBe(401);
    expect(await (await call("admin-token", { seconds: 60 }))!.json()).toEqual({ seconds: 60 });
    resetPollFloorCache();
    expect(await (await call("admin-token"))!.json()).toEqual({ seconds: 60 });
  });
});

describe("probe scheduler", () => {
  afterEach(() => vi.unstubAllGlobals());
  beforeEach(() => {
    igSeq = 0;
  });

  let igSeq = 0;
  async function activeTenant(env: Awaited<ReturnType<typeof makeHostedEnv>>["env"]): Promise<string> {
    const { tenant } = await createTenant(env, { meta_app_kind: "publik" });
    await patchTenant(env.DB, tenant.tenant_id, {
      status: "active",
      mode: "polling",
      ig_user_id: igSeq++ === 0 ? ME : `${ME}${igSeq}`,
      meta_token_encrypted: await encryptSecret(env.TOKEN_KEK, tenant.tenant_id, "IGAAtoken"),
    });
    await new TenantDb(env.DB, tenant.tenant_id).upsertCampaign(campaign("c1", "m1"), true);
    return tenant.tenant_id;
  }

  function stubInstagram(comments: unknown[]): void {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/m1/comments")) return Response.json({ data: comments });
      if (url.includes("/conversations")) return Response.json({ data: [] });
      return Response.json({ data: [] });
    });
  }

  it("does nothing when the probe is off", async () => {
    const { env, dispatches } = makeHostedEnv();
    await activeTenant(env);
    expect(await startProbeMinute(env)).toBe(0);
    expect(dispatches).toEqual([]);
  });

  it("in shadow mode finds the work but wakes nobody", async () => {
    const { env, dispatches } = makeHostedEnv({ PROBE_MODE: "shadow" } as never);
    const id = await activeTenant(env);
    stubInstagram([{ id: "k1", text: "link", timestamp: new Date().toISOString(), from: { id: "fan" } }]);
    const out = await probeRound(env, [id]);
    expect(out).toEqual([{ tenantId: id, wake: true, reason: "comments" }]);
    expect(dispatches).toEqual([]);
  });

  it("in on mode wakes the object with work, only for covered tenants", async () => {
    const { env, dispatches } = makeHostedEnv({ PROBE_MODE: "on" } as never);
    const id = await activeTenant(env);
    stubInstagram([{ id: "k1", text: "link", timestamp: new Date().toISOString(), from: { id: "fan" } }]);
    await probeRound(env, [id]);
    expect(dispatches.map((d) => [d.tenantId, d.path])).toEqual([[id, "/poll"]]);

    const other = makeHostedEnv({ PROBE_MODE: "on", PROBE_TENANTS: "t_someone_else" } as never);
    await activeTenant(other.env);
    expect(await startProbeMinute(other.env)).toBe(0);
  });

  it("skips tenants that are not active", async () => {
    const { env, dispatches } = makeHostedEnv({ PROBE_MODE: "on" } as never);
    const id = await activeTenant(env);
    await patchTenant(env.DB, id, { status: "paused_credit" });
    expect(await probeRound(env, [id])).toEqual([{ tenantId: id, wake: false, reason: "skip" }]);
    expect(dispatches).toEqual([]);
  });

  it("runs one round per poll interval in a minute and hands chunks to the queue", async () => {
    const { env } = makeHostedEnv({ PROBE_MODE: "on", HOSTED_POLL_INTERVAL_SECONDS: "15" } as never);
    resetPollFloorCache();
    const sleeps: number[] = [];
    let rounds = 0;
    const spy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await runProbeRounds(env, [], {
      sleep: async (ms) => {
        sleeps.push(ms);
        rounds++;
      },
    });
    spy.mockRestore();
    expect(sleeps.length).toBe(3); // 4 rounds: the first starts at once
    expect(rounds).toBe(3);

    // Shadow mode: one round a minute, so it does not double the Instagram reads.
    const shadow = makeHostedEnv({ PROBE_MODE: "shadow", HOSTED_POLL_INTERVAL_SECONDS: "15" } as never);
    const shadowSleeps: number[] = [];
    await runProbeRounds(shadow.env, [], { sleep: async (ms) => void shadowSleeps.push(ms) });
    expect(shadowSleeps).toEqual([]);

    const sent: unknown[] = [];
    const queued = makeHostedEnv({ PROBE_MODE: "shadow" } as never);
    for (let i = 0; i < 25; i++) await activeTenant(queued.env);
    (queued.env as unknown as { PROBE_QUEUE: unknown }).PROBE_QUEUE = { sendBatch: async (b: unknown[]) => void sent.push(...b) };
    expect(await startProbeMinute(queued.env)).toBe(25);
    expect(sent).toHaveLength(2);
  });
});
