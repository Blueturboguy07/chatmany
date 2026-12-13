// TikTokRunner — one tenant's TikTok work: read the comments of the watched videos and post ONE
// public reply under a matching comment. It runs inside the tenant's Durable Object (do.ts) next
// to the Instagram runner and shares nothing with it but the balance answer: its own tables
// (tiktokDb.ts), its own storage keys (all start with "tt:"), its own cooldown, its own status.
//
// The rules (contract 3.3):
//   * answer a top-level comment, not written by the account, not older than the automation's
//     `since`, that has a keyword and no excluded word (engine/match.ts), from a person this
//     automation has not answered yet; the first automation (oldest) on the video that matches
//     answers, so one comment never gets two replies;
//   * claim before send: the claim key is per person per automation, so even an unclear failure
//     (no answer from TikTok) can never produce a second reply; a claim is released only when
//     TikTok clearly refused (nothing was posted);
//   * at most one reply every 2 seconds and 60 an hour per tenant; a refused reply (or a rate
//     limit) stops TikTok work for 10 minutes, doubling up to an hour;
//   * the access token is refreshed with under 2 hours left; a refresh TikTok refuses as invalid
//     turns the account to needs_reconnect and TikTok work stops;
//   * an empty publik balance (the gate, or the Instagram side's paused_credit) stops replies;
//   * polls and replies are counted in D1 only (metering.ts UNIT_TIKTOK_*), never reported.
//
// CPU and subrequests: at most a few videos per poll (the ones with new comments, the others in
// turn), at most `pagesPerVideo` comment pages each, newest first, and paging stops at the first
// comment older than the last one seen on that video (its watermark).

import { commentTriggers } from "../engine/match";
import type { TikTokClient, TikTokComment, TikTokProfile } from "../api/tiktokMcp";
import { TikTokCallError } from "../api/tiktokMcp";
import type { TikTokTokenSet } from "../auth/tiktokOauth";
import { TikTokOAuthError } from "../auth/tiktokOauth";
import type { TikTokCampaign } from "../types";
import type { BalanceGate } from "./balance";
import type { MeterStorage } from "./metering";
import { UNIT_TIKTOK_POLL, UNIT_TIKTOK_REPLY } from "./metering";
import { replyClaimKey } from "./tiktokDb";
import type { TikTokCommentOutcome, TikTokDb, TikTokStatus, TikTokTokens } from "./tiktokDb";

export interface TikTokLimits {
  /** At most one reply in this many ms, per tenant. */
  minReplyIntervalMs: number;
  /** Replies (posted or unclear) per rolling hour, per tenant. */
  hourlyReplyCap: number;
  /** Replies per run, so one run stays short. */
  maxRepliesPerRun: number;
  /** Wall-clock budget per run. */
  runBudgetMs: number;
  /** First cooldown after a refused reply or a rate limit; doubles while it repeats. */
  refusalCooldownSeconds: number;
  maxCooldownSeconds: number;
  /** With this many watched videos or fewer, every poll reads every video. */
  pollAllVideosUpTo: number;
  /** Above that: at most this many videos with a recent new comment per poll... */
  maxHotVideosPerPoll: number;
  /** ...and this many of the others, in turn. */
  coldVideosPerPoll: number;
  /** A video counts as recent for this long after its last new comment. */
  hotVideoSeconds: number;
  /** Comment pages read per video per poll, newest first. */
  pagesPerVideo: number;
  commentsPerPage: number;
  /** Look-back under a video's watermark (same-second comments, clock skew). */
  overlapSeconds: number;
  /** A comment older than this is never answered (keeps far inside the 90-day retention). */
  actionableSeconds: number;
  /** Refresh the access token when it has less than this left. */
  refreshWithinSeconds: number;
  /** A comment TikTok refuses this many times is given up (no reply), so it cannot block the tenant. */
  maxRefusalsPerComment: number;
  /** Auth failures in a row (after refreshes) before the account needs a reconnect. */
  maxAuthFailures: number;
  /** Spacing between two read calls (TikTok: 6 calls per second per tool). */
  callSpacingMs: number;
}

export const DEFAULT_TIKTOK_LIMITS: TikTokLimits = {
  minReplyIntervalMs: 2000,
  hourlyReplyCap: 60,
  maxRepliesPerRun: 10,
  runBudgetMs: 60_000,
  refusalCooldownSeconds: 10 * 60,
  maxCooldownSeconds: 60 * 60,
  pollAllVideosUpTo: 4,
  maxHotVideosPerPoll: 4,
  coldVideosPerPoll: 2,
  hotVideoSeconds: 30 * 60,
  pagesPerVideo: 2,
  commentsPerPage: 30,
  overlapSeconds: 120,
  actionableSeconds: 30 * 86400,
  refreshWithinSeconds: 2 * 3600,
  maxRefusalsPerComment: 3,
  maxAuthFailures: 3,
  callSpacingMs: 200,
};

/** Durable Object storage keys of the TikTok runner. Every one starts with "tt:". */
export const TT_KEYS = {
  cooldownUntil: "tt:cooldown_until",
  cooldownStreak: "tt:cooldown_streak",
  lastReplyMs: "tt:last_reply_ms",
  watermarks: "tt:wm",
  hot: "tt:hot",
  coldIdx: "tt:cold_idx",
  refusals: "tt:refusals",
  authFailures: "tt:auth_failures",
  forceRefresh: "tt:force_refresh",
  lastFailure: "tt:last_failure",
} as const;

export const CREDIT_REASON = "Replies paused: the publik balance is empty";
export const RECONNECT_REASON = "TikTok asks you to connect again.";

export interface TikTokRunReport {
  /** Comment pages read. */
  reads: number;
  /** Comments that matched an automation and were settled (replied, already answered, given up). */
  matched: number;
  replies: number;
  /** Replies sent with no clear answer (may be posted; never sent again). */
  unclear: number;
  skipped: null | "cooldown" | "credit" | "auth" | "needs_reconnect";
  refused: boolean;
  rateLimited: boolean;
  /** No TikTok automation is on: poll slowly. */
  idle?: boolean;
  /** TikTok work must stop for this tenant (needs_reconnect). */
  stop?: boolean;
}

export interface TikTokRunnerDeps {
  tenantId: string;
  db: TikTokDb;
  /** Where the D1-only units go (TenantDb.addUsage). */
  usage: { addUsage(slug: string, units: number): Promise<void> };
  storage: MeterStorage;
  /** The account's lower-cased username: its own comments are never answered. */
  accountKey: string | null;
  /** The account's status as stored now. */
  status: TikTokStatus;
  tokens: {
    read(): Promise<TikTokTokens | null>;
    write(t: TikTokTokens & { scope?: string | null }): Promise<void>;
  };
  /** Absent (no TIKTOK_CLIENT_ID): the token is used until it lapses and never refreshed. */
  refresh?: (refreshToken: string) => Promise<TikTokTokenSet>;
  client: (accessToken: string) => TikTokClient;
  balance?: BalanceGate;
  /** The Instagram side's credit pause (tenant status paused_credit). */
  pausedForCredit?: () => Promise<boolean>;
  onStatus: (status: TikTokStatus, reason: string | null) => Promise<void>;
  /** The profile read after a refresh (name changes). The avatar is never stored. */
  onProfile?: (p: TikTokProfile) => Promise<void>;
  limits?: Partial<TikTokLimits>;
  now?: () => number;
  clockMs?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

interface RunCtx {
  startedMs: number;
  stop: boolean;
  /** Reply attempts this run (posted, unclear or refused): the D1 count. */
  attempts: number;
  /** Replies that count against the caps (posted or unclear). */
  sent: number;
  hourRemaining: number;
  lastReplyMs: number;
  lastCallMs: number;
  watermarks: Record<string, number>;
  refusals: Record<string, number>;
  hot: Set<string>;
  authFailed: boolean;
  callsOk: boolean;
}

type Answer = "done" | "deferred" | "stop";

export class TikTokRunner {
  private readonly limits: TikTokLimits;
  private readonly now: () => number;
  private readonly clockMs: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;
  private status: TikTokStatus;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: TikTokRunnerDeps) {
    this.limits = { ...DEFAULT_TIKTOK_LIMITS, ...(deps.limits ?? {}) };
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
    this.clockMs = deps.clockMs ?? (() => Date.now());
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = deps.random ?? Math.random;
    this.status = deps.status;
  }

  private exclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // ---- entry points ----

  /** One TikTok poll for this tenant. */
  runPoll(): Promise<TikTokRunReport> {
    return this.exclusive(async () => {
      const report: TikTokRunReport = { reads: 0, matched: 0, replies: 0, unclear: 0, skipped: null, refused: false, rateLimited: false };
      if (this.status === "needs_reconnect") {
        report.skipped = "needs_reconnect";
        report.stop = true;
        return report;
      }
      // Nothing switched on: no TikTok call, nothing counted.
      const campaigns = await this.deps.db.getActiveCampaigns();
      if (campaigns.length === 0) {
        report.idle = true;
        return report;
      }
      if (this.now() < (await this.cooldownUntil())) {
        report.skipped = "cooldown";
        return report;
      }
      // An empty wallet: no read, no reply. Comments wait under the watermarks for a top-up.
      if (await this.creditGate()) {
        report.skipped = "credit";
        return report;
      }
      const token = await this.ensureToken();
      if (token === "reconnect") {
        await this.markNeedsReconnect();
        report.skipped = "needs_reconnect";
        report.stop = true;
        return report;
      }
      if (token === null) {
        report.skipped = "auth";
        return report;
      }

      const client = this.deps.client(token);
      const ctx = await this.begin();
      const byVideo = new Map<string, TikTokCampaign[]>();
      for (const c of campaigns) byVideo.set(c.media_id, [...(byVideo.get(c.media_id) ?? []), c]);
      for (const videoId of await this.pickVideos([...byVideo.keys()])) {
        if (ctx.stop || this.outOfTime(ctx)) break;
        await this.pollVideo(ctx, report, client, videoId, byVideo.get(videoId)!);
      }
      await this.end(ctx, report, [...byVideo.keys()]);
      if (report.stop) await this.markNeedsReconnect();
      return report;
    });
  }

  /**
   * Make sure the stored access token has its normal margin (the Worker's media and status routes
   * ask for this through the object, so only the object ever refreshes: two refreshes of one
   * rotating refresh token could lock the account out).
   */
  ensureFresh(): Promise<"ok" | "needs_reconnect" | "unavailable"> {
    return this.exclusive(async () => {
      if (this.status === "needs_reconnect") return "needs_reconnect";
      const token = await this.ensureToken();
      if (token === "reconnect") {
        await this.markNeedsReconnect();
        return "needs_reconnect";
      }
      return token === null ? "unavailable" : "ok";
    });
  }

  async cooldownUntil(): Promise<number> {
    return (await this.deps.storage.get<number>(TT_KEYS.cooldownUntil)) ?? 0;
  }

  // ---- one video ----

  private async pollVideo(ctx: RunCtx, report: TikTokRunReport, client: TikTokClient, videoId: string, campaigns: TikTokCampaign[]): Promise<void> {
    const t = this.now();
    const mark = ctx.watermarks[videoId] ?? 0;
    const minSince = Math.min(...campaigns.map((c) => c.since ?? 0));
    const floor = Math.max(mark > 0 ? mark - this.limits.overlapSeconds : 0, minSince, t - this.limits.actionableSeconds);

    const read: TikTokComment[] = [];
    const seen = new Set<string>();
    let complete = false;
    let newest = 0;
    let cursor: string | number | null = null;
    for (let page = 0; page < this.limits.pagesPerVideo; page++) {
      if (ctx.stop || this.outOfTime(ctx)) break;
      await this.paceCall(ctx);
      let res;
      try {
        res = await client.listComments(videoId, cursor, this.limits.commentsPerPage);
        report.reads++;
        ctx.callsOk = true;
      } catch (e) {
        await this.readFailed(ctx, report, videoId, e);
        return;
      }
      let reachedFloor = false;
      for (const c of res.items) {
        if (c.createTime > newest) newest = c.createTime;
        if (c.createTime > 0 && c.createTime < floor) {
          reachedFloor = true;
          continue;
        }
        if (seen.has(c.id)) continue; // TikTok may repeat items past 500 comments
        seen.add(c.id);
        read.push(c);
      }
      if (reachedFloor || !res.hasMore || res.cursor === null) {
        complete = true;
        break;
      }
      cursor = res.cursor;
    }

    const candidates = read.filter((c) => this.answerable(c));
    const handled = candidates.length > 0 ? await this.deps.db.processedCommentIds(candidates.map((c) => c.id)) : new Set<string>();
    // Oldest first: the earliest commenter is answered first, and a deferred comment marks the
    // place the next poll must read back to.
    const fresh = candidates.filter((c) => !handled.has(c.id)).sort((a, b) => a.createTime - b.createTime);
    if (fresh.length > 0) ctx.hot.add(videoId);

    const noMatch: Array<{ commentId: string; videoId: string; commenterId: string | null; campaignId: string; outcome: TikTokCommentOutcome }> = [];
    let deferredFrom: number | null = null;
    let stopped = false;
    for (const c of fresh) {
      if (ctx.stop) {
        stopped = true;
        break;
      }
      const campaign = campaigns.find((k) => (!k.since || c.createTime >= k.since) && commentTriggers(c.text, k.keywords, k.exclude));
      if (!campaign) {
        noMatch.push({ commentId: c.id, videoId, commenterId: personId(c), campaignId: "-", outcome: "no_match" });
        continue;
      }
      const answer = await this.answer(ctx, report, client, c, campaign);
      if (answer === "deferred" && deferredFrom === null) deferredFrom = c.createTime;
      if (answer === "stop") {
        stopped = true;
        break;
      }
    }
    await this.deps.db.markCommentsProcessed(noMatch);

    // The watermark moves only when this poll saw everything down to it. A comment left for later
    // (a cap, the run budget) keeps the watermark at its time, so the next poll reads back to it.
    if (complete && !stopped) {
      ctx.watermarks[videoId] = deferredFrom !== null ? deferredFrom : Math.max(mark, newest);
    }
  }

  /** A comment the rules allow an answer to, before any automation is asked. */
  private answerable(c: TikTokComment): boolean {
    if (!c.id || c.isReply || c.isOwner || c.isHidden) return false;
    if (this.deps.accountKey && c.username && c.username.toLowerCase() === this.deps.accountKey) return false;
    // No readable time: it could be from before the automation started, so it is never answered.
    return c.createTime > 0;
  }

  // ---- one reply ----

  private async answer(ctx: RunCtx, report: TikTokRunReport, client: TikTokClient, c: TikTokComment, campaign: TikTokCampaign): Promise<Answer> {
    const db = this.deps.db;
    const person = personId(c) ?? `c:${c.id}`;
    const settle = async (outcome: TikTokCommentOutcome, extra: Array<"reply_posted" | "reply_unclear"> = []) => {
      await db.logEvents([
        { campaignId: campaign.campaign_id, type: "comment_matched", commenterId: person },
        ...extra.map((type) => ({ campaignId: campaign.campaign_id, type, commenterId: person })),
      ]);
      await db.markCommentsProcessed([{ commentId: c.id, videoId: c.videoId, commenterId: person, campaignId: campaign.campaign_id, outcome }]);
      report.matched++;
    };

    // One reply per person per automation.
    if (await db.hasPerson(campaign.campaign_id, person)) {
      await settle("already_answered");
      return "done";
    }
    if (this.sendsExhausted(ctx)) return "deferred";

    const key = replyClaimKey(campaign.campaign_id, person);
    if (!(await db.claimReply(key))) {
      // An earlier attempt holds the claim: it posted, or its outcome was unclear. Never again.
      await settle("already_answered");
      return "done";
    }

    await this.paceReply(ctx);
    const texts = campaign.public_reply.texts;
    const text = texts[Math.min(texts.length - 1, Math.floor(this.random() * texts.length))]!;
    ctx.attempts++;
    try {
      const { replyId } = await client.replyToComment(c.videoId, c.id, text);
      ctx.lastReplyMs = this.clockMs();
      ctx.sent++;
      ctx.callsOk = true;
      await db.recordReply({ campaignId: campaign.campaign_id, commenterId: person, username: c.username, commentId: c.id, replyId });
      await settle("replied", ["reply_posted"]);
      report.replies++;
      return "done";
    } catch (e) {
      ctx.lastReplyMs = this.clockMs();
      const err = asCallError(e);
      await this.noteFailure("reply", err);
      if (err.kind === "unknown") {
        // TikTok may have posted it. The claim stays, the comment is settled, nothing is retried.
        ctx.sent++;
        report.unclear++;
        await settle("unclear", ["reply_unclear"]);
        ctx.stop = true;
        return "stop";
      }
      // A clear refusal: nothing was posted, so the claim goes and a later try is safe.
      await db.releaseReply(key);
      ctx.stop = true;
      if (err.kind === "auth") {
        ctx.authFailed = true;
        return "stop";
      }
      if (err.kind === "rate_limit") {
        report.rateLimited = true;
        return "stop";
      }
      report.refused = true;
      const tries = (ctx.refusals[c.id] ?? 0) + 1;
      if (err.detail.permanent || tries >= this.limits.maxRefusalsPerComment) {
        delete ctx.refusals[c.id];
        await settle("refused");
      } else {
        ctx.refusals[c.id] = tries;
      }
      return "stop";
    }
  }

  // ---- run bookkeeping ----

  private async begin(): Promise<RunCtx> {
    const s = this.deps.storage;
    const sentLastHour = await this.deps.db.countEvents(["reply_posted", "reply_unclear"], this.now() - 3600);
    return {
      startedMs: this.clockMs(),
      stop: false,
      attempts: 0,
      sent: 0,
      hourRemaining: Math.max(0, this.limits.hourlyReplyCap - sentLastHour),
      lastReplyMs: (await s.get<number>(TT_KEYS.lastReplyMs)) ?? 0,
      lastCallMs: 0,
      watermarks: { ...((await s.get<Record<string, number>>(TT_KEYS.watermarks)) ?? {}) },
      refusals: { ...((await s.get<Record<string, number>>(TT_KEYS.refusals)) ?? {}) },
      hot: new Set<string>(),
      authFailed: false,
      callsOk: false,
    };
  }

  private async end(ctx: RunCtx, report: TikTokRunReport, watched: string[]): Promise<void> {
    const s = this.deps.storage;
    const keep = new Set(watched);
    for (const id of Object.keys(ctx.watermarks)) if (!keep.has(id)) delete ctx.watermarks[id];
    await s.put(TT_KEYS.watermarks, ctx.watermarks);
    const refusalIds = Object.keys(ctx.refusals);
    for (const id of refusalIds.slice(0, Math.max(0, refusalIds.length - 200))) delete ctx.refusals[id];
    await s.put(TT_KEYS.refusals, ctx.refusals);
    if (ctx.lastReplyMs > 0) await s.put(TT_KEYS.lastReplyMs, ctx.lastReplyMs);

    const t = this.now();
    const hot = (await s.get<Record<string, number>>(TT_KEYS.hot)) ?? {};
    for (const id of ctx.hot) hot[id] = t;
    for (const id of Object.keys(hot)) if (t - hot[id]! > this.limits.hotVideoSeconds || !keep.has(id)) delete hot[id];
    await s.put(TT_KEYS.hot, hot);

    // Cooldown: 10 minutes, then 20, 40, up to an hour while TikTok keeps refusing.
    const streak = (await s.get<number>(TT_KEYS.cooldownStreak)) ?? 0;
    if (report.refused || report.rateLimited) {
      const wait = Math.min(this.limits.maxCooldownSeconds, this.limits.refusalCooldownSeconds * 2 ** Math.min(streak, 10));
      await s.put(TT_KEYS.cooldownUntil, t + wait);
      await s.put(TT_KEYS.cooldownStreak, streak + 1);
    } else if (report.replies > 0 && streak > 0) {
      await s.put(TT_KEYS.cooldownStreak, 0);
    }

    // Auth: a refused token forces a refresh next run; refused again and again, connect again.
    if (ctx.authFailed) {
      const n = ((await s.get<number>(TT_KEYS.authFailures)) ?? 0) + 1;
      await s.put(TT_KEYS.authFailures, n);
      await s.put(TT_KEYS.forceRefresh, true);
      if (n >= this.limits.maxAuthFailures) report.stop = true;
    } else if (ctx.callsOk && ((await s.get<number>(TT_KEYS.authFailures)) ?? 0) > 0) {
      await s.put(TT_KEYS.authFailures, 0);
    }

    // D1 only, never reported (metering.ts LOCAL_ONLY_UNITS).
    await this.deps.usage.addUsage(UNIT_TIKTOK_POLL, 1);
    if (ctx.attempts > 0) await this.deps.usage.addUsage(UNIT_TIKTOK_REPLY, ctx.attempts);
  }

  private sendsExhausted(ctx: RunCtx): boolean {
    return ctx.sent >= this.limits.maxRepliesPerRun || ctx.sent >= ctx.hourRemaining || this.outOfTime(ctx);
  }

  private outOfTime(ctx: RunCtx): boolean {
    return this.clockMs() - ctx.startedMs > this.limits.runBudgetMs;
  }

  private async paceReply(ctx: RunCtx): Promise<void> {
    const wait = ctx.lastReplyMs + this.limits.minReplyIntervalMs - this.clockMs();
    if (wait > 0) await this.sleep(wait);
  }

  private async paceCall(ctx: RunCtx): Promise<void> {
    const wait = ctx.lastCallMs + this.limits.callSpacingMs - this.clockMs();
    if (ctx.lastCallMs > 0 && wait > 0) await this.sleep(wait);
    ctx.lastCallMs = this.clockMs();
  }

  private async readFailed(ctx: RunCtx, report: TikTokRunReport, videoId: string, e: unknown): Promise<void> {
    const err = asCallError(e);
    await this.noteFailure(`read ${videoId}`, err);
    if (err.kind === "auth") {
      ctx.authFailed = true;
      ctx.stop = true;
    } else if (err.kind === "rate_limit") {
      report.rateLimited = true;
      ctx.stop = true;
    }
    // refused / unknown: skip this video this time; the watermark stays.
  }

  /** The last failure, for the operator's /meter view. No token, no comment text. */
  private async noteFailure(label: string, err: TikTokCallError): Promise<void> {
    await this.deps.storage.put(TT_KEYS.lastFailure, {
      at: this.now(),
      label,
      kind: err.kind,
      code: err.detail.code ?? null,
      status: err.detail.status ?? null,
      message: err.message.slice(0, 300),
    });
    console.warn(`[chatmany] ${this.deps.tenantId}: TikTok ${label} failed (${err.kind}): ${err.message.slice(0, 200)}`);
  }

  /** Which videos this poll reads: all while few; else the recent ones and the others in turn. */
  private async pickVideos(all: string[]): Promise<string[]> {
    if (all.length <= this.limits.pollAllVideosUpTo) return all;
    const s = this.deps.storage;
    const t = this.now();
    const hotMap = (await s.get<Record<string, number>>(TT_KEYS.hot)) ?? {};
    const hot = all
      .filter((id) => t - (hotMap[id] ?? 0) <= this.limits.hotVideoSeconds)
      .sort((a, b) => (hotMap[b] ?? 0) - (hotMap[a] ?? 0))
      .slice(0, this.limits.maxHotVideosPerPoll);
    const hotSet = new Set(hot);
    const cold = all.filter((id) => !hotSet.has(id)).sort();
    const picked = [...hot];
    if (cold.length > 0) {
      const start = ((await s.get<number>(TT_KEYS.coldIdx)) ?? 0) % cold.length;
      const n = Math.min(this.limits.coldVideosPerPoll, cold.length);
      for (let i = 0; i < n; i++) picked.push(cold[(start + i) % cold.length]!);
      await s.put(TT_KEYS.coldIdx, (start + n) % cold.length);
    }
    return picked;
  }

  // ---- credit and token ----

  /** True when replies must stop for want of credit. Keeps the TikTok status in step. */
  private async creditGate(): Promise<boolean> {
    let paused = (await this.deps.pausedForCredit?.()) === true;
    if (!paused && this.deps.balance) paused = (await this.deps.balance.check()) === "empty";
    if (paused && this.status === "active") {
      this.status = "paused_credit";
      await this.deps.onStatus("paused_credit", CREDIT_REASON);
    } else if (!paused && this.status === "paused_credit") {
      this.status = "active";
      await this.deps.onStatus("active", null);
    }
    return paused;
  }

  /** A usable access token, "reconnect" when TikTok refused the refresh, null when none now. */
  private async ensureToken(): Promise<string | "reconnect" | null> {
    const tokens = await this.deps.tokens.read();
    if (!tokens) return null;
    const t = this.now();
    if (tokens.refreshExpiresAt <= t) return "reconnect";
    const forced = (await this.deps.storage.get<boolean>(TT_KEYS.forceRefresh)) === true;
    if (!forced && tokens.accessExpiresAt - t > this.limits.refreshWithinSeconds) return tokens.accessToken;
    const stillGood = tokens.accessExpiresAt > t + 60 ? tokens.accessToken : null;
    if (!this.deps.refresh) return forced ? null : stillGood;
    let set: TikTokTokenSet;
    try {
      set = await this.deps.refresh(tokens.refreshToken);
    } catch (e) {
      if (e instanceof TikTokOAuthError && e.kind === "invalid_grant") return "reconnect";
      console.warn(`[chatmany] ${this.deps.tenantId}: TikTok token refresh failed (${e instanceof Error ? e.message.slice(0, 200) : "error"})`);
      return forced ? null : stillGood;
    }
    const next = {
      accessToken: set.accessToken,
      // TikTok may rotate the refresh token: keep the one that came back.
      refreshToken: set.refreshToken ?? tokens.refreshToken,
      accessExpiresAt: t + set.expiresIn,
      refreshExpiresAt: set.refreshExpiresIn ? t + set.refreshExpiresIn : tokens.refreshExpiresAt,
      scope: set.scope,
    };
    await this.deps.tokens.write(next);
    if (forced) await this.deps.storage.put(TT_KEYS.forceRefresh, false);
    if (this.deps.onProfile) {
      try {
        await this.deps.onProfile(await this.deps.client(next.accessToken).getProfile());
      } catch {
        // a name refresh is a nicety
      }
    }
    return next.accessToken;
  }

  private async markNeedsReconnect(): Promise<void> {
    if (this.status === "needs_reconnect") return;
    this.status = "needs_reconnect";
    await this.deps.onStatus("needs_reconnect", RECONNECT_REASON);
  }
}

/** The person a comment is from: TikTok's user_id, else the lower-cased username. */
export function personId(c: TikTokComment): string | null {
  if (c.commenterId) return c.commenterId;
  if (c.username) return `u:${c.username.toLowerCase()}`;
  return null;
}

function asCallError(e: unknown): TikTokCallError {
  if (e instanceof TikTokCallError) return e;
  // Anything else (a bug, a dropped connection surfacing as a plain Error): unclear by default,
  // which is the safe reading for a send.
  return new TikTokCallError(e instanceof Error ? e.message : String(e), "unknown");
}
