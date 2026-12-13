// The TikTok runner's rules (contract 3.3): what gets a reply, one reply per person per automation,
// claim before send, limits and cooldown, token refresh and needs_reconnect, the credit pause,
// D1-only metering, and how far a poll reads.

import { describe, expect, it } from "vitest";
import { TikTokOAuthError } from "../src/auth/tiktokOauth";
import type { TikTokTokenSet } from "../src/auth/tiktokOauth";
import { TenantDb } from "../src/tenant/db";
import { UNIT_TIKTOK_POLL, UNIT_TIKTOK_REPLY } from "../src/tenant/metering";
import { TikTokDb } from "../src/tenant/tiktokDb";
import type { TikTokTokens } from "../src/tenant/tiktokDb";
import { TT_KEYS, TikTokRunner } from "../src/tenant/tiktokRunner";
import type { TikTokLimits } from "../src/tenant/tiktokRunner";
import type { BalanceGate } from "../src/tenant/balance";
import type { TikTokCampaign } from "../src/types";
import { makeTestDb } from "./helpers/fakeD1";
import { FakeStorage } from "./helpers/fakeStorage";
import { FakeTikTokClient, ttComment } from "./helpers/fakeTikTokClient";

// The data layer stamps rows with the real clock, so the runner's clock starts there too.
const T0 = Math.floor(Date.now() / 1000);

function ttCampaign(over: Partial<TikTokCampaign> = {}): TikTokCampaign {
  return {
    campaign_id: "k1",
    platform: "tiktok",
    media_id: "v1",
    keywords: ["link"],
    exclude: ["spam"],
    public_reply: { enabled: true, texts: ["Sent you the link!", "Check your inbox"] },
    since: T0 - 3600,
    ...over,
  };
}

interface HarnessOptions {
  limits?: Partial<TikTokLimits>;
  tokens?: Partial<TikTokTokens>;
  refresh?: (rt: string) => Promise<TikTokTokenSet>;
  pausedForCredit?: () => Promise<boolean>;
  balance?: "ok" | "empty";
  status?: "active" | "needs_reconnect" | "paused_credit";
  tenantId?: string;
  d1?: D1Database;
}

function harness(opts: HarnessOptions = {}) {
  const tenantId = opts.tenantId ?? "t_tt";
  const d1 = opts.d1 ?? makeTestDb();
  const db = new TikTokDb(d1, tenantId);
  const usage = new TenantDb(d1, tenantId);
  const storage = new FakeStorage();
  const client = new FakeTikTokClient();
  const clock = { s: T0, ms: T0 * 1000 };
  let tokens: TikTokTokens = {
    accessToken: "access-1",
    refreshToken: "refresh-1",
    accessExpiresAt: T0 + 86400,
    refreshExpiresAt: T0 + 365 * 86400,
    ...opts.tokens,
  };
  const statuses: Array<[string, string | null]> = [];
  const refreshes: string[] = [];
  const tokensUsed: string[] = [];
  const sleeps: number[] = [];
  let balance = opts.balance;
  const runner = new TikTokRunner({
    tenantId,
    db,
    usage,
    storage,
    accountKey: "creator",
    status: opts.status ?? "active",
    tokens: {
      read: async () => tokens,
      write: async (t) => {
        tokens = { accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt, refreshExpiresAt: t.refreshExpiresAt };
      },
    },
    refresh:
      opts.refresh ??
      (async (rt) => {
        refreshes.push(rt);
        return { accessToken: "access-2", refreshToken: "refresh-2", expiresIn: 86400, refreshExpiresIn: 31536000, scope: null };
      }),
    client: (token) => {
      tokensUsed.push(token);
      return client;
    },
    ...(opts.pausedForCredit ? { pausedForCredit: opts.pausedForCredit } : {}),
    ...(balance ? { balance: { check: async () => balance } as unknown as BalanceGate } : {}),
    onStatus: async (s, r) => {
      statuses.push([s, r]);
    },
    limits: { callSpacingMs: 0, ...opts.limits },
    now: () => clock.s,
    clockMs: () => clock.ms,
    sleep: async (ms) => {
      sleeps.push(ms);
      clock.ms += ms;
    },
    random: () => 0,
  });
  return {
    d1,
    db,
    usage,
    storage,
    client,
    runner,
    statuses,
    refreshes,
    tokensUsed,
    sleeps,
    get tokens() {
      return tokens;
    },
    setBalance(b: "ok" | "empty") {
      balance = b;
    },
    advance(seconds: number) {
      clock.s += seconds;
      clock.ms += seconds * 1000;
    },
  };
}

async function claims(d1: D1Database, tenant = "t_tt"): Promise<string[]> {
  const rows = await d1.prepare("SELECT key FROM send_claims WHERE tenant_id = ?").bind(tenant).all<{ key: string }>();
  return rows.results.map((r) => r.key);
}

describe("what gets a reply", () => {
  it("answers a matching top-level comment once, with a text from the list, and records it", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 60, text: "LINK please" })]);

    const report = await h.runner.runPoll();
    expect(report).toMatchObject({ replies: 1, matched: 1, skipped: null, refused: false });
    expect(h.client.replies).toEqual([{ videoId: "v1", commentId: "c1", text: "Sent you the link!" }]);
    expect(await h.db.listPeople(null)).toMatchObject([{ campaign_id: "k1", commenter_id: "user-c1", username: "name_c1", comment_id: "c1", reply_id: "r-c1" }]);
    expect(await h.db.eventCountsByType("k1", 0)).toEqual({ comment_matched: 1, reply_posted: 1, reply_unclear: 0 });

    // The next poll reads the same comment and does nothing with it.
    const again = await h.runner.runPoll();
    expect(again.replies).toBe(0);
    expect(h.client.replies).toHaveLength(1);
  });

  it("never answers the account's own comment, a reply, a hidden comment, or a comment without a time", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [
      ttComment("own", { at: T0 - 50, isOwner: true }),
      ttComment("own2", { at: T0 - 49, username: "Creator" }),
      ttComment("reply", { at: T0 - 48, isReply: true }),
      ttComment("hidden", { at: T0 - 47, isHidden: true }),
      ttComment("notime", { at: 0 }),
    ]);
    const report = await h.runner.runPoll();
    expect(report.replies).toBe(0);
    expect(h.client.replies).toEqual([]);
  });

  it("does not answer a comment from before the automation's start, or one with an excluded word", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign({ since: T0 - 100 }));
    h.client.seed("v1", [
      ttComment("old", { at: T0 - 101 }),
      ttComment("excluded", { at: T0 - 10, text: "link spam" }),
      ttComment("nomatch", { at: T0 - 9, text: "nice video" }),
      ttComment("fair", { at: T0 - 8, text: "linked in?" }),
    ]);
    await h.runner.runPoll();
    expect(h.client.replies).toEqual([]);
  });

  it("answers one person once per automation, and again under another automation", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    await h.db.upsertCampaign(ttCampaign({ campaign_id: "k2", media_id: "v2" }));
    h.client.seed("v1", [ttComment("a1", { at: T0 - 30, commenterId: "p1" }), ttComment("a2", { at: T0 - 20, commenterId: "p1" })]);
    h.client.seed("v2", [ttComment("b1", { at: T0 - 10, commenterId: "p1" })]);
    await h.runner.runPoll();
    expect(h.client.replies.map((r) => r.commentId).sort()).toEqual(["a1", "b1"]);
    // Both comments under k1 count as matched; one reply.
    expect(await h.db.eventCountsByType("k1", 0)).toEqual({ comment_matched: 2, reply_posted: 1, reply_unclear: 0 });
  });

  it("answers a comment with the first matching automation only", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign({ campaign_id: "first" }));
    h.advance(1);
    await h.db.upsertCampaign(ttCampaign({ campaign_id: "second", keywords: ["link", "pdf"] }));
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    await h.runner.runPoll();
    expect(h.client.replies).toHaveLength(1);
    expect((await h.db.listPeople(null)).map((p) => p.campaign_id)).toEqual(["first"]);
  });

  it("makes no TikTok call and counts nothing while no automation is on", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign(), false);
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    const report = await h.runner.runPoll();
    expect(report.idle).toBe(true);
    expect(h.client.reads).toEqual([]);
    expect(await h.usage.usageForMonth()).toEqual([]);
  });
});

describe("claim before send", () => {
  it("never replies twice when TikTok posted the reply but the answer was lost", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 60, commenterId: "p1" })]);
    h.client.replyFailures = ["unknown_after"];

    const first = await h.runner.runPoll();
    expect(first.unclear).toBe(1);
    expect(h.client.replies).toHaveLength(1); // TikTok did post it
    expect(await claims(h.d1)).toEqual(["tt:reply:k1:p1"]);

    // The same comment, and a new comment by the same person: no second reply, ever.
    h.client.seed("v1", [ttComment("c2", { at: T0 - 1, commenterId: "p1" })]);
    h.advance(30);
    await h.runner.runPoll();
    h.advance(30);
    await h.runner.runPoll();
    expect(h.client.replies).toHaveLength(1);
    expect(await h.db.eventCountsByType(null, 0)).toMatchObject({ reply_unclear: 1, reply_posted: 0 });
  });

  it("keeps the claim when the call failed with no answer before TikTok saw it", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 60, commenterId: "p1" })]);
    h.client.replyFailures = ["unknown_before"];
    await h.runner.runPoll();
    h.advance(60);
    await h.runner.runPoll();
    expect(h.client.replies).toEqual([]);
    expect(await claims(h.d1)).toEqual(["tt:reply:k1:p1"]);
  });
});

describe("limits and cooldown", () => {
  it("spaces replies two seconds apart", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 30 }), ttComment("c2", { at: T0 - 20 }), ttComment("c3", { at: T0 - 10 })]);
    await h.runner.runPoll();
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["c1", "c2", "c3"]); // oldest first
    expect(h.sleeps.filter((ms) => ms >= 1900)).toHaveLength(2);
  });

  it("stops at 60 replies an hour and answers the rest later", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    await h.db.logEvents(Array.from({ length: 59 }, () => ({ campaignId: "k1", type: "reply_posted" as const, commenterId: "x" })));
    h.client.seed("v1", [ttComment("c1", { at: T0 - 30 }), ttComment("c2", { at: T0 - 20 }), ttComment("c3", { at: T0 - 10 })]);
    await h.runner.runPoll();
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["c1"]);
    // An hour later (the events are older than an hour by then) the others are answered.
    h.advance(3601);
    await h.runner.runPoll();
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["c1", "c2", "c3"]);
  });

  it("cools down 10 minutes after a refused reply, doubling, and then answers", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 30, commenterId: "p1" })]);
    h.client.replyFailures = ["refused"];

    const first = await h.runner.runPoll();
    expect(first.refused).toBe(true);
    expect(await h.runner.cooldownUntil()).toBe(T0 + 600);
    expect(await claims(h.d1)).toEqual([]); // nothing was posted: the claim is released

    h.advance(300);
    const during = await h.runner.runPoll();
    expect(during.skipped).toBe("cooldown");
    expect(h.client.reads).toHaveLength(1);

    h.advance(301);
    h.client.replyFailures = ["refused"];
    await h.runner.runPoll();
    expect(await h.runner.cooldownUntil()).toBe(T0 + 601 + 1200);

    h.advance(1201);
    const after = await h.runner.runPoll();
    expect(after.replies).toBe(1);
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["c1"]);
    expect(await h.storage.get(TT_KEYS.cooldownStreak)).toBe(0);
  });

  it("gives up a comment TikTok refuses as gone, without blocking the next one", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("gone", { at: T0 - 30, commenterId: "p1" }), ttComment("ok", { at: T0 - 20, commenterId: "p2" })]);
    h.client.replyFailures = ["refused_permanent"];
    await h.runner.runPoll();
    h.advance(601);
    await h.runner.runPoll();
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["ok"]);
  });

  it("cools down on a rate limit while reading", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.readFailures = ["rate_limit"];
    const report = await h.runner.runPoll();
    expect(report.rateLimited).toBe(true);
    expect(await h.runner.cooldownUntil()).toBe(T0 + 600);
  });
});

describe("token refresh", () => {
  it("refreshes with under two hours left and keeps the refresh token that comes back", async () => {
    const h = harness({ tokens: { accessExpiresAt: T0 + 3600 } });
    await h.db.upsertCampaign(ttCampaign());
    await h.runner.runPoll();
    expect(h.refreshes).toEqual(["refresh-1"]);
    expect(h.tokens).toMatchObject({ accessToken: "access-2", refreshToken: "refresh-2", accessExpiresAt: T0 + 86400 });
    expect(h.tokensUsed).toContain("access-2");
  });

  it("does not refresh a token with more than two hours left", async () => {
    const h = harness({ tokens: { accessExpiresAt: T0 + 3 * 3600 } });
    await h.db.upsertCampaign(ttCampaign());
    await h.runner.runPoll();
    expect(h.refreshes).toEqual([]);
  });

  it("turns to needs_reconnect when TikTok refuses the refresh as invalid, and stops", async () => {
    const h = harness({
      tokens: { accessExpiresAt: T0 + 60 },
      refresh: async () => {
        throw new TikTokOAuthError("invalid_grant", "invalid_grant", 400);
      },
    });
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    const report = await h.runner.runPoll();
    expect(report).toMatchObject({ skipped: "needs_reconnect", stop: true });
    expect(h.statuses).toEqual([["needs_reconnect", "TikTok asks you to connect again."]]);
    expect(h.client.reads).toEqual([]);
    expect((await h.runner.runPoll()).stop).toBe(true);
  });

  it("keeps using a still-valid token when the refresh fails for another reason", async () => {
    const h = harness({
      tokens: { accessExpiresAt: T0 + 3600 },
      refresh: async () => {
        throw new TikTokOAuthError("down", "unavailable", 503);
      },
    });
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    expect((await h.runner.runPoll()).replies).toBe(1);
    expect(h.statuses).toEqual([]);
  });

  it("needs a reconnect when the refresh token itself has lapsed", async () => {
    const h = harness({ tokens: { refreshExpiresAt: T0 - 1 } });
    await h.db.upsertCampaign(ttCampaign());
    expect((await h.runner.runPoll()).skipped).toBe("needs_reconnect");
  });

  it("forces a refresh after TikTok refuses the token, and asks for a reconnect after three in a row", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.readFailures = ["auth"];
    await h.runner.runPoll();
    expect(await h.storage.get(TT_KEYS.forceRefresh)).toBe(true);
    h.advance(30);
    h.client.readFailures = ["auth"];
    await h.runner.runPoll();
    expect(h.refreshes).toEqual(["refresh-1"]);
    h.advance(30);
    h.client.readFailures = ["auth"];
    const third = await h.runner.runPoll();
    expect(third.stop).toBe(true);
    expect(h.statuses.at(-1)?.[0]).toBe("needs_reconnect");
  });
});

describe("credit", () => {
  it("an empty publik balance stops replies and reads, and a top-up resumes them", async () => {
    const h = harness({ balance: "empty" });
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    const paused = await h.runner.runPoll();
    expect(paused.skipped).toBe("credit");
    expect(h.client.reads).toEqual([]);
    expect(h.statuses).toEqual([["paused_credit", "Replies paused: the publik balance is empty"]]);

    h.setBalance("ok");
    h.advance(60);
    const resumed = await h.runner.runPoll();
    expect(resumed.replies).toBe(1);
    expect(h.statuses.at(-1)).toEqual(["active", null]);
  });

  it("the Instagram side's paused_credit stops TikTok replies too", async () => {
    let paused = true;
    const h = harness({ pausedForCredit: async () => paused });
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 })]);
    expect((await h.runner.runPoll()).skipped).toBe("credit");
    expect(h.client.replies).toEqual([]);
    paused = false;
    expect((await h.runner.runPoll()).replies).toBe(1);
  });
});

describe("metering", () => {
  it("counts polls and reply attempts in D1 under the TikTok units", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign());
    h.client.seed("v1", [ttComment("c1", { at: T0 - 5 }), ttComment("c2", { at: T0 - 4 })]);
    await h.runner.runPoll();
    const rows = Object.fromEntries((await h.usage.usageForMonth()).map((r) => [r.slug, r]));
    expect(rows[UNIT_TIKTOK_POLL]).toMatchObject({ units: 1, reported: 0 });
    expect(rows[UNIT_TIKTOK_REPLY]).toMatchObject({ units: 2, reported: 0 });
    expect(Object.keys(rows).sort()).toEqual([UNIT_TIKTOK_POLL, UNIT_TIKTOK_REPLY].sort());
  });
});

describe("how far a poll reads", () => {
  it("stops paging at the last comment seen, newest first", async () => {
    const h = harness({ limits: { pagesPerVideo: 5, commentsPerPage: 10 } });
    await h.db.upsertCampaign(ttCampaign({ since: T0 - 10_000 }));
    // One comment a minute, so the 2-minute look-back under the watermark holds only a few.
    h.client.seed("v1", Array.from({ length: 25 }, (_, i) => ttComment(`c${i}`, { at: T0 - 5000 + i * 60, text: "hello" })));
    await h.runner.runPoll();
    expect(h.client.reads).toHaveLength(3); // 25 comments, 10 per page
    h.client.reads = [];
    h.advance(30);
    h.client.seed("v1", [ttComment("new", { at: T0 + 20, text: "link" })]);
    await h.runner.runPoll();
    expect(h.client.reads).toHaveLength(1); // the first page reaches the watermark
    expect(h.client.replies.map((r) => r.commentId)).toEqual(["new"]);
  });

  it("reads at most a few videos per poll and every video in turn", async () => {
    const h = harness({ limits: { pollAllVideosUpTo: 2, maxHotVideosPerPoll: 1, coldVideosPerPoll: 1 } });
    for (let i = 1; i <= 5; i++) await h.db.upsertCampaign(ttCampaign({ campaign_id: `k${i}`, media_id: `v${i}` }));
    const seen = new Set<string>();
    for (let poll = 0; poll < 5; poll++) {
      h.client.reads = [];
      await h.runner.runPoll();
      expect(new Set(h.client.reads.map((r) => r.videoId)).size).toBeLessThanOrEqual(2);
      h.client.reads.forEach((r) => seen.add(r.videoId));
      h.advance(30);
    }
    expect([...seen].sort()).toEqual(["v1", "v2", "v3", "v4", "v5"]);
  });

  it("skips one video TikTok refuses and still reads the others", async () => {
    const h = harness();
    await h.db.upsertCampaign(ttCampaign({ campaign_id: "a", media_id: "va" }));
    await h.db.upsertCampaign(ttCampaign({ campaign_id: "b", media_id: "vb" }));
    h.client.seed("vb", [ttComment("c1", { at: T0 - 5 })]);
    h.client.readFailures = ["refused"];
    const report = await h.runner.runPoll();
    expect(report.replies).toBe(1);
    expect(report.refused).toBe(false);
  });
});

describe("isolation", () => {
  it("one tenant's TikTok rows and claims never reach another", async () => {
    const d1 = makeTestDb();
    const a = harness({ d1, tenantId: "t_a" });
    const b = harness({ d1, tenantId: "t_b" });
    await a.db.upsertCampaign(ttCampaign());
    await b.db.upsertCampaign(ttCampaign());
    a.client.seed("v1", [ttComment("same", { at: T0 - 5, commenterId: "p1" })]);
    b.client.seed("v1", [ttComment("same", { at: T0 - 5, commenterId: "p1" })]);
    await a.runner.runPoll();
    await b.runner.runPoll();
    expect(a.client.replies).toHaveLength(1);
    expect(b.client.replies).toHaveLength(1);
    expect(await claims(d1, "t_a")).toEqual(["tt:reply:k1:p1"]);
    expect(await claims(d1, "t_b")).toEqual(["tt:reply:k1:p1"]);
    await a.db.eraseAll();
    expect(await a.db.listPeople(null)).toEqual([]);
    expect(await b.db.listPeople(null)).toHaveLength(1);
    expect(await b.db.getActiveCampaigns()).toHaveLength(1);
  });
});
