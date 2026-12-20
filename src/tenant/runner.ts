// TenantRunner — everything one hosted creator's work needs, with no reference to any other
// tenant. The Durable Object (src/tenant/do.ts) is a thin wrapper around this class; the logic
// lives here so it can be tested without a workerd runtime.
//
// WHY A DURABLE OBJECT PER TENANT — the whole reason Cloudflare was chosen
// -----------------------------------------------------------------------
// Cloudflare is NOT the cheapest host per event (Vercel Functions on the Supabase publik already
// pays for is roughly half the marginal price). It is the only one of the candidates whose
// isolation primitive is native: one object per tenant, addressed by name, single-threaded.
// Every production failure chatmany has had was an isolation failure:
//
//   * 2026-08-23 `exceededCpu` — the account-wide cron tick ran one D1 query per comment across
//     every active campaign, was killed mid-loop, and left later commenters silently unserved.
//     Here, each tenant's work happens in that tenant's object, under that object's own CPU
//     budget and its own alarm retry. One creator's viral reel cannot kill another's tick.
//   * 2026-09-01 D1 free-tier daily row reads — one unindexed global count took the whole
//     account down for the rest of the UTC day. Here every hot query is tenant-prefixed.
//   * 2026-09-15 the 613 death spiral — `claimPollSlot` was time-based only, so cron runs up to
//     15 minutes long OVERLAPPED, sent concurrently, saturated Instagram's rate limit and were
//     killed at the cron wall clock with locks still held. A Durable Object IS the run lock:
//     there is exactly one runner per tenant, always, and `runExclusive` below keeps it that way
//     within an invocation too.
//
// The cron therefore does no work inline. It fans out to objects, and each object re-arms its
// own alarm.

import { InstagramApiError } from "../api/client";
import type { InstagramClient } from "../api/client";
import { Engine } from "../engine/engine";
import { SendQueue } from "../queue/queue";
import type { NormalizedComment, NormalizedEvent, NormalizedMessage } from "../types";
import { toUnixSeconds } from "../runtime";
import type { TenantDb } from "./db";
import type { BalanceGate } from "./balance";
import type { CreditState, MeterStorage, UsageMeter } from "./metering";
import { UNIT_EVENT, UNIT_POLL, UNIT_SEND } from "./metering";

/**
 * Instagram accepts a private reply only within 7 days of the comment (engine.ts). A comment older
 * than that can never get a DM, so it is not read into the engine and not metered: the creator
 * does not pay for history, and a comment whose processed row was deleted by the 90-day retention
 * job (retention.ts) cannot come back as a new one.
 */
export const ACTIONABLE_COMMENT_SECONDS = 7 * 86400;

export interface RunnerLimits {
  /** Outbound Graph calls per run. The live build settled on 15-30 after the 613 spiral. */
  maxSendsPerRun: number;
  /** New comments admitted per run, so one viral post yields between runs. */
  maxNewCommentsPerRun: number;
  /** Wall-clock budget per run, well under the Durable Object alarm retry window. */
  runBudgetMs: number;
  /** Cooldown after Instagram answers 613, per tenant. */
  rateLimitCooldownSeconds: number;
  /** Per-tenant opening sends per rolling hour. */
  hourlySendCap: number;
  /** Comment pages walked per media per sweep run. */
  sweepPagesPerRun: number;
  /** Spacing between sends, ms. */
  sendIntervalMs: number;
  /** With this many watched posts or fewer, every poll reads every post. */
  pollAllMediaUpTo: number;
  /** Above that: at most this many posts with a recent new comment are read on every poll. */
  maxHotMediaPerPoll: number;
  /** Above that: this many of the other posts are read on each poll, in turn. */
  coldMediaPerPoll: number;
  /** A post counts as recent for this long after its last new comment. */
  hotMediaSeconds: number;
  /** Instagram's own use figure (percent) at which this tenant stops and cools down. */
  usageStopPercent: number;
  /** Comments per page on a poll read. */
  pollPageSize: number;
  /**
   * A busy post: when a whole page of a poll read is new and recent, more new comments can sit on
   * the next page. The poll follows up to this many more pages instead of leaving them to the
   * backlog sweep, which reaches each post only once per (posts x 20 min).
   */
  extraPagesPerPoll: number;
}

export const DEFAULT_LIMITS: RunnerLimits = {
  maxSendsPerRun: 25,
  maxNewCommentsPerRun: 200,
  runBudgetMs: 4 * 60_000,
  rateLimitCooldownSeconds: 180,
  hourlySendCap: 750,
  sweepPagesPerRun: 8,
  sendIntervalMs: 1200,
  pollAllMediaUpTo: 4,
  maxHotMediaPerPoll: 8,
  coldMediaPerPoll: 3,
  hotMediaSeconds: 30 * 60,
  usageStopPercent: 90,
  pollPageSize: 50,
  extraPagesPerPoll: 3,
};

export interface RunnerDeps {
  tenantId: string;
  db: TenantDb;
  storage: MeterStorage;
  client: InstagramClient;
  meter: UsageMeter;
  /** publik's answer to "can this wallet still pay?". Absent: nothing is paused for credit. */
  balance?: BalanceGate;
  /** The connected account's IG user id, so we never answer our own comments. */
  igUserId?: string | null;
  /** Persist a status change on the tenants row (paused_credit, paused_meta, ...). */
  onStatus?: (status: "active" | "paused_credit" | "paused_meta", reason: string | null) => Promise<void>;
  limits?: Partial<RunnerLimits>;
  now?: () => number;
}

export interface RunReport {
  events: number;
  sends: number;
  skipped: "cooldown" | "credit" | null;
  rateLimited: boolean;
  /** True when the tenant has no automation switched on: the caller polls it slowly. */
  idle?: boolean;
  /** True when Instagram refused the token and nothing could be read: the caller polls slowly. */
  tokenRejected?: boolean;
}

/** The tenants.paused_reason of a refused token. The status route reads it as "token expired". */
export const TOKEN_REJECTED_REASON = "Instagram ended this connection — connect again to resume";

const K_COOLDOWN = "rate_limited_until";
const K_LAST_SEND = "last_send_at_ms";
const K_PAUSED_CREDIT = "paused_credit";
/** Unix time at which a refused token was reported to the tenants row; 0 or absent = none. */
export const K_TOKEN_REJECTED = "token_rejected_at";
const K_SWEEP_IDX = "sweep_media_idx";
const K_SWEEP_CURSOR = "sweep_cursor:";
/** Post id -> unix seconds of its last new comment (pickMedia). */
const K_MEDIA_HOT = "media_hot";
/** Where the turn through the other posts stands. */
const K_COLD_IDX = "media_cold_idx";
/** Instagram's last rate-limit header for this tenant: {at, percent, raw}. Read by /meter. */
export const K_GRAPH_USAGE = "graph_usage";
/** The last failed send: {at, label, failure, tag, message}. No handle, no IGSID. Read by /meter. */
export const K_LAST_SEND_FAILURE = "last_send_failure";
/** How many cooldowns in a row ended in another rate limit. Each one doubles the next cooldown. */
const K_COOLDOWN_STREAK = "rate_limited_streak";
/** The longest cooldown, however long the streak. */
export const MAX_COOLDOWN_SECONDS = 60 * 60;
/** Newest inbound DM time (unix seconds) the message poll has read. */
const K_MSG_CURSOR = "msg_poll_cursor";
/** Look-back under the message cursor, as the single-tenant poller (src/poller/messagePoll.ts). */
const MSG_OVERLAP_SECONDS = 120;

export class TenantRunner {
  private readonly limits: RunnerLimits;
  private readonly now: () => number;
  private chain: Promise<unknown> = Promise.resolve();
  /** This run: Instagram refused the token on a read (code 190). Reset in newReport(). */
  private rejected = false;
  /** This run: at least one comment page was read. Reset in newReport(). */
  private readOk = false;

  constructor(private readonly deps: RunnerDeps) {
    this.limits = { ...DEFAULT_LIMITS, ...(deps.limits ?? {}) };
    this.now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  }

  /**
   * Serialize everything this tenant does. A Durable Object delivers one request at a time, but
   * an awaited storage or network call still lets a second request interleave — and two
   * concurrent senders for one account is exactly the overlapping-run 613 spiral. Nothing below
   * runs outside this queue.
   */
  private runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.chain.then(fn, fn);
    this.chain = next.catch(() => undefined);
    return next;
  }

  // ---- entry points ----

  /**
   * Webhook deliveries (the default path). Events are metered whether or not they match, once
   * each: Meta delivers again when an answer is slow, and that delivery is not a new event.
   */
  handleEvents(events: NormalizedEvent[]): Promise<RunReport> {
    return this.runExclusive(async () => {
      const report = this.newReport();
      for (const evt of events) await this.meterEventOnce(report, eventKey(evt));
      const guard = await this.guard(report);
      if (guard) return await this.finish(report);

      const ctx = await this.begin(report);
      const campaigns = await this.deps.db.getActiveCampaigns();
      for (const evt of events) {
        if (this.outOfBudget(ctx, report)) break;
        if (evt.kind === "comment") await ctx.engine.handleComment(evt, campaigns);
        else await ctx.engine.handleMessage(evt, campaigns);
      }
      await this.end(ctx);
      return await this.finish(report);
    });
  }

  /** Polling fallback: one tick for this tenant, newest page of each active media. */
  runPoll(): Promise<RunReport> {
    return this.runExclusive(async () => {
      const report = this.newReport();
      // A tenant with nothing switched on has nothing to watch: no Graph call and no metered
      // poll. This matters once the poll runs every few seconds (HOSTED_POLL_INTERVAL_SECONDS).
      const campaigns = await this.deps.db.getActiveCampaigns();
      if (campaigns.length === 0) {
        report.idle = true;
        return await this.finish(report);
      }

      // Guard first: a paused tenant makes no Graph call, so it is not charged for a poll either.
      const guard = await this.guard(report);
      if (guard) return await this.finish(report);
      await this.deps.meter.record(UNIT_POLL, 1);

      const ctx = await this.begin(report);
      const media = await this.pickMedia([...new Set(campaigns.map((c) => c.media_id))]);
      for (const mediaId of media) {
        if (this.outOfBudget(ctx, report)) break;
        let page = await this.safeGetComments(mediaId, this.limits.pollPageSize);
        if (!page) {
          // A refused token fails every read: do not ask once per post.
          if (this.rejected) break;
          continue;
        }
        for (let extra = 0; ; extra++) {
          const followOn = page.next && extra < this.limits.extraPagesPerPoll && (await this.wholePageNew(page.comments));
          await this.ingestComments(ctx, report, page.comments, campaigns);
          if (!followOn || this.outOfBudget(ctx, report)) break;
          const more = await this.safeGetComments(mediaId, this.limits.pollPageSize, page.next);
          if (!more) break;
          page = more;
        }
      }
      if (!this.rejected) await this.pollMessages(ctx, report, campaigns);
      await this.noteGraphUsage(report);
      await this.end(ctx);
      return await this.finish(report);
    });
  }

  /**
   * Backlog sweep: walk one media's comment pages from a stored cursor, rotating media between
   * runs. The newest-100 read window is why ~1,850 ghost-reel comments were never seen at all —
   * a comment that scrolls out of the window before its retry is lost unless something walks the
   * history.
   */
  runSweep(): Promise<RunReport> {
    return this.runExclusive(async () => {
      const report = this.newReport();
      const guard = await this.guard(report);
      if (guard) return await this.finish(report);

      const ctx = await this.begin(report);
      const campaigns = await this.deps.db.getActiveCampaigns();
      const media = [...new Set(campaigns.map((c) => c.media_id))];
      if (media.length > 0) {
        const idx = ((await this.deps.storage.get<number>(K_SWEEP_IDX)) ?? 0) % media.length;
        const mediaId = media[idx]!;
        let cursor = await this.deps.storage.get<string>(K_SWEEP_CURSOR + mediaId);
        for (let page = 0; page < this.limits.sweepPagesPerRun; page++) {
          if (this.outOfBudget(ctx, report)) break;
          const res = await this.safeGetComments(mediaId, 50, cursor);
          if (!res) break;
          await this.deps.meter.record(UNIT_POLL, 1);
          await this.ingestComments(ctx, report, res.comments, campaigns);
          if (!res.next) {
            cursor = undefined; // end of history: start again from the newest next time round
            break;
          }
          cursor = res.next;
        }
        await this.deps.storage.put(K_SWEEP_CURSOR + mediaId, cursor ?? "");
        await this.deps.storage.put(K_SWEEP_IDX, idx + 1);
      }
      await this.end(ctx);
      return await this.finish(report);
    });
  }

  /** Flush metered units without doing any Instagram work (the usage alarm). */
  flushUsage(force = false): Promise<void> {
    return this.runExclusive(async () => {
      const res = await this.deps.meter.flush(force);
      await this.applyCredit(res.credit);
    });
  }

  /** Is this tenant currently stopped for want of credit? */
  async isPausedForCredit(): Promise<boolean> {
    return (await this.deps.storage.get<boolean>(K_PAUSED_CREDIT)) === true;
  }

  async cooldownUntil(): Promise<number> {
    return (await this.deps.storage.get<number>(K_COOLDOWN)) ?? 0;
  }

  // ---- internals ----

  private newReport(): RunReport {
    this.rejected = false;
    this.readOk = false;
    return { events: 0, sends: 0, skipped: null, rateLimited: false };
  }

  /**
   * Instagram refused the token (code 190) and nothing could be read: tell the creator. The daily
   * refresh only looks at the expiry date, so after a password change or a security reset the
   * tenant stayed "active" and its automations sent nothing for three days (2026-12-14). The
   * status is written once; a later good read (the creator connected again) clears the mark.
   */
  private async noteToken(report: RunReport): Promise<void> {
    const marked = ((await this.deps.storage.get<number>(K_TOKEN_REJECTED)) ?? 0) > 0;
    if (this.rejected && !this.readOk) {
      report.tokenRejected = true;
      if (!marked) {
        await this.deps.storage.put(K_TOKEN_REJECTED, this.now());
        await this.deps.onStatus?.("paused_meta", TOKEN_REJECTED_REASON);
      }
    } else if (this.readOk && marked) {
      await this.deps.storage.put(K_TOKEN_REJECTED, 0);
    }
  }

  /** Returns true when this run must not send anything. */
  private async guard(report: RunReport): Promise<boolean> {
    if (this.now() < (await this.cooldownUntil())) {
      report.skipped = "cooldown";
      return true;
    }
    // Ask publik (cached) before any work that can send: an empty wallet sends no reply.
    // check() remembers its own answers, so the gate's cache clock is not reset here.
    if (this.deps.balance) await this.applyCredit(await this.deps.balance.check(), { fromGate: true });
    if (await this.isPausedForCredit()) {
      // Events keep being ingested and stored; only the sending stops, so a top-up resumes the
      // backlog in order rather than losing it.
      report.skipped = "credit";
      return true;
    }
    return false;
  }

  private async begin(report: RunReport): Promise<RunContext> {
    const startedAt = Date.now();
    const lastSendAt = (await this.deps.storage.get<number>(K_LAST_SEND)) ?? 0;
    const sentThisHour = await this.deps.db.countEventsForTenant("opening_sent", this.now() - 3600);
    const queue = new SendQueue({
      minIntervalMs: this.limits.sendIntervalMs,
      initialLastSendAt: lastSendAt,
      // No in-queue retry on a rate limit. Sleeping through 1s + 2s + 4s of backoff inside the
      // run and trying again is what kept the account's 613 limit permanently saturated on
      // 2026-09-15; the tenant stops instead, cools down, and picks the comment up next run.
      maxRetries: 0,
    });
    const ctx: RunContext = { startedAt, queue, newComments: 0, hotMedia: new Set<string>(), hourRemaining: Math.max(0, this.limits.hourlySendCap - sentThisHour), engine: null as unknown as Engine };
    ctx.engine = new Engine(this.deps.db, this.deps.client, queue, {
      onSendAttempt: () => {
        report.sends++;
        void this.deps.meter.record(UNIT_SEND, 1);
      },
      onRateLimit: () => {
        report.rateLimited = true;
      },
      onSendFailure: (label, failure, tag, message) => {
        void this.deps.storage.put(K_LAST_SEND_FAILURE, { at: this.now(), label, failure, tag, message });
      },
      sendsExhausted: () =>
        report.sends >= this.limits.maxSendsPerRun ||
        report.sends >= ctx.hourRemaining ||
        Date.now() - ctx.startedAt > this.limits.runBudgetMs,
    });
    return ctx;
  }

  private async end(ctx: RunContext): Promise<void> {
    if (ctx.queue.lastSendAtMs > 0) await this.deps.storage.put(K_LAST_SEND, ctx.queue.lastSendAtMs);
    if (ctx.hotMedia.size > 0) {
      const hot = (await this.deps.storage.get<Record<string, number>>(K_MEDIA_HOT)) ?? {};
      const t = this.now();
      for (const id of ctx.hotMedia) hot[id] = t;
      for (const id of Object.keys(hot)) if (t - hot[id]! > this.limits.hotMediaSeconds) delete hot[id];
      await this.deps.storage.put(K_MEDIA_HOT, hot);
    }
  }

  /**
   * Which posts this poll reads. One Graph read per post per poll is fine for a few posts; a
   * creator who watches 25 posts would make 6,000 reads an hour, which is the path to Instagram's
   * rate limit (the 613 spiral). So above `pollAllMediaUpTo` posts, a poll reads the posts that
   * had a new comment in the last `hotMediaSeconds` (newest first, capped) and takes the others
   * in turn, a few per poll. Every post is still read every few polls.
   */
  private async pickMedia(all: string[]): Promise<string[]> {
    if (all.length <= this.limits.pollAllMediaUpTo) return all;
    const t = this.now();
    const hotMap = (await this.deps.storage.get<Record<string, number>>(K_MEDIA_HOT)) ?? {};
    const hot = all
      .filter((id) => t - (hotMap[id] ?? 0) <= this.limits.hotMediaSeconds)
      .sort((a, b) => (hotMap[b] ?? 0) - (hotMap[a] ?? 0))
      .slice(0, this.limits.maxHotMediaPerPoll);
    const hotSet = new Set(hot);
    const cold = all.filter((id) => !hotSet.has(id)).sort();
    const picked = [...hot];
    if (cold.length > 0) {
      const start = ((await this.deps.storage.get<number>(K_COLD_IDX)) ?? 0) % cold.length;
      const n = Math.min(this.limits.coldMediaPerPoll, cold.length);
      for (let i = 0; i < n; i++) picked.push(cold[(start + i) % cold.length]!);
      await this.deps.storage.put(K_COLD_IDX, (start + n) % cold.length);
    }
    return picked;
  }

  /**
   * Keep Instagram's own figure for how much of the rate limit this account has used, and stop
   * before the limit instead of at it. The header is read from the last Graph answer of the poll.
   */
  private async noteGraphUsage(report: RunReport): Promise<void> {
    const raw = (this.deps.client as { lastUsage?: string | null }).lastUsage;
    if (!raw) return;
    const percent = usagePercent(raw);
    await this.deps.storage.put(K_GRAPH_USAGE, { at: this.now(), percent, raw: raw.slice(0, 600) });
    if (percent !== null && percent >= this.limits.usageStopPercent) {
      console.warn(`[chatmany] ${this.deps.tenantId}: Instagram use is at ${percent}%; cooling down`);
      report.rateLimited = true;
    }
  }

  private outOfBudget(ctx: RunContext, report: RunReport): boolean {
    if (report.rateLimited) return true; // stop the moment Instagram says back off
    if (Date.now() - ctx.startedAt > this.limits.runBudgetMs) return true;
    return ctx.newComments >= this.limits.maxNewCommentsPerRun;
  }

  private async finish(report: RunReport): Promise<RunReport> {
    await this.noteToken(report);
    if (report.rateLimited) {
      // 3 minutes, then 6, 12, ... up to an hour while Instagram keeps saying stop. One fixed
      // 3-minute wait retried a spam-limited account 20 times an hour.
      const streak = (await this.deps.storage.get<number>(K_COOLDOWN_STREAK)) ?? 0;
      const wait = Math.min(MAX_COOLDOWN_SECONDS, this.limits.rateLimitCooldownSeconds * 2 ** Math.min(streak, 10));
      await this.deps.storage.put(K_COOLDOWN, this.now() + wait);
      await this.deps.storage.put(K_COOLDOWN_STREAK, streak + 1);
    } else if (report.sends > 0) {
      // A run that sent with no rate limit ends the streak.
      if ((await this.deps.storage.get<number>(K_COOLDOWN_STREAK)) ?? 0) await this.deps.storage.put(K_COOLDOWN_STREAK, 0);
    }
    const res = await this.deps.meter.flush();
    await this.applyCredit(res.credit);
    return report;
  }

  /**
   * Pause or resume on publik's answer. `null` (no answer: nothing was reported, publik was
   * unreachable) changes nothing. It used to be read as "can pay", so the first flush with nothing
   * to report resumed a tenant that publik had just paused.
   */
  private async applyCredit(credit: CreditState, opts: { fromGate?: boolean } = {}): Promise<void> {
    if (credit === null) return;
    // A flush answer is publik's newest word on the wallet: the gate keeps it as a fresh check.
    if (this.deps.balance && !opts.fromGate) await this.deps.balance.remember(credit);
    const paused = await this.isPausedForCredit();
    if (credit === "empty" && !paused) {
      await this.deps.storage.put(K_PAUSED_CREDIT, true);
      await this.deps.onStatus?.("paused_credit", "Replies paused: the publik balance is empty");
    } else if (credit === "ok" && paused) {
      await this.deps.storage.put(K_PAUSED_CREDIT, false);
      await this.deps.onStatus?.("active", null);
    }
  }

  /**
   * Admit a page of comments: ONE batched processed-comment lookup, then the engine. The batched
   * lookup is the `exceededCpu` fix — the old path made a D1 round trip per comment.
   */
  /**
   * True when a full page holds only recent comments this tenant has never seen (no processed row,
   * no metered row). Then the next page may hold new comments too. Old comments never count, so an
   * old post never makes the poll walk its history.
   */
  private async wholePageNew(comments: Array<{ id: string; timestamp?: string }>): Promise<boolean> {
    if (comments.length < this.limits.pollPageSize) return false;
    const oldest = this.now() - ACTIONABLE_COMMENT_SECONDS;
    if (comments.some((c) => !c.id || !(toUnixSeconds(c.timestamp) >= oldest))) return false;
    const ids = comments.map((c) => c.id);
    if ((await this.deps.db.processedCommentIds(ids)).size > 0) return false;
    return (await this.deps.db.meteredEventKeys(ids.map(commentKey))).size === 0;
  }

  private async ingestComments(
    ctx: RunContext,
    report: RunReport,
    comments: Array<{ id: string; text?: string; timestamp?: string; username?: string; from?: { id: string; username?: string } }>,
    campaigns: Awaited<ReturnType<TenantDb["getActiveCampaigns"]>>,
  ): Promise<void> {
    const oldest = this.now() - ACTIONABLE_COMMENT_SECONDS;
    const fresh = comments.filter((c) => {
      if (!c.id || !c.from?.id || c.from.id === this.deps.igUserId) return false;
      const at = toUnixSeconds(c.timestamp);
      return !(at > 0 && at < oldest);
    });
    if (fresh.length === 0) return;
    const seen = await this.deps.db.processedCommentIds(fresh.map((c) => c.id));
    const unseen = fresh.filter((c) => !seen.has(c.id));
    if (unseen.length === 0) return;
    // A comment stays unprocessed while its DM waits for a retry (rate limit, send budget, hourly
    // cap), and comes back unprocessed when its automation is deleted. It is read again on every
    // poll and sweep, and used to be charged again each time. Now it is charged the first time only.
    const charged = await this.deps.db.meteredEventKeys(unseen.map((c) => commentKey(c.id)));
    for (const c of unseen) {
      if (this.outOfBudget(ctx, report)) return;
      ctx.newComments++;
      const mediaOfComment = (c as { media_id?: string }).media_id;
      if (mediaOfComment) ctx.hotMedia.add(mediaOfComment);
      await this.meterEventOnce(report, commentKey(c.id), charged);
      const evt: NormalizedComment = {
        kind: "comment",
        comment_id: c.id,
        igsid: c.from!.id,
        username: c.from?.username ?? c.username,
        text: c.text ?? "",
        media_id: (c as { media_id?: string }).media_id ?? "",
        timestamp: toUnixSeconds(c.timestamp),
      };
      await ctx.engine.handleComment(evt, campaigns);
    }
  }

  private async pollMessages(
    ctx: RunContext,
    report: RunReport,
    campaigns: Awaited<ReturnType<TenantDb["getActiveCampaigns"]>>,
  ): Promise<void> {
    if (this.outOfBudget(ctx, report)) return;
    let conversations;
    try {
      conversations = await this.deps.client.getConversations(20);
    } catch (e) {
      console.warn(`[chatmany] ${this.deps.tenantId}: conversation read failed (${msg(e)})`);
      return;
    }
    // Every poll reads the same 20 conversations again. The engine ignores a message it already
    // acted on, but each read used to be metered as a new event, so one DM was billed every 15
    // seconds for as long as it stayed in the newest 20. Now a message is read again only inside
    // a short look-back under the cursor, is charged only when it is newer than the cursor, and
    // only once ever (its id in metered_events).
    //
    // The first read has no cursor. Everything it finds was in the inbox before chatmany watched
    // it, so it is not charged: the cursor starts at the read time (or the newest message, if a
    // clock runs ahead), and only messages after that count.
    const cursor = (await this.deps.storage.get<number>(K_MSG_CURSOR)) ?? 0;
    const firstRead = cursor === 0;
    let newest = firstRead ? this.now() : cursor;
    try {
      for (const convo of conversations) {
        for (const m of convo.messages?.data ?? []) {
          if (this.outOfBudget(ctx, report)) return;
          const from = m.from?.id;
          if (!from || from === this.deps.igUserId) continue;
          const at = toUnixSeconds(m.created_time);
          if (!firstRead && at < cursor - MSG_OVERLAP_SECONDS) continue;
          const evt: NormalizedMessage = { kind: "message", igsid: from, ...(m.id ? { message_id: m.id } : {}), text: m.message, timestamp: at };
          if (!firstRead && at > cursor) await this.meterEventOnce(report, eventKey(evt));
          if (at > newest) newest = at;
          await ctx.engine.handleMessage(evt, campaigns);
        }
      }
    } finally {
      if (newest > cursor) await this.deps.storage.put(K_MSG_CURSOR, newest);
    }
  }

  /**
   * Charge one inbound event, the first time this tenant ever sees it. `known` is a batch lookup
   * done up front (a page of comments); the insert is the authority either way, so two reads that
   * race each other still charge once.
   */
  private async meterEventOnce(report: RunReport, key: string, known?: Set<string>): Promise<void> {
    if (known?.has(key)) return;
    if (!(await this.deps.db.claimMeteredEvent(key))) return;
    report.events++;
    await this.deps.meter.record(UNIT_EVENT, 1);
  }

  private async safeGetComments(
    mediaId: string,
    limit: number,
    after?: string,
  ): Promise<{ comments: Array<{ id: string; text?: string; timestamp?: string; username?: string; from?: { id: string; username?: string } }>; next?: string } | null> {
    try {
      const page = await this.deps.client.getCommentsPage(mediaId, limit, after);
      this.readOk = true;
      return { comments: page.comments.map((c) => ({ ...c, media_id: mediaId })), next: page.next };
    } catch (e) {
      if (e instanceof InstagramApiError && e.isTokenRejected) this.rejected = true;
      console.warn(`[chatmany] ${this.deps.tenantId}: comment read failed for ${mediaId} (${msg(e)})`);
      return null;
    }
  }
}

/** metered_events key for a comment (schema 0007). The same from a poll, a sweep and a webhook. */
export function commentKey(commentId: string): string {
  return `c:${commentId}`;
}

/** metered_events key for any inbound event. A DM without an id falls back to sender, time, payload. */
export function eventKey(evt: NormalizedEvent): string {
  if (evt.kind === "comment") return commentKey(evt.comment_id);
  if (evt.message_id) return `m:${evt.message_id}`;
  return `m:${evt.igsid}:${evt.timestamp}:${evt.payload ?? ""}`;
}

interface RunContext {
  startedAt: number;
  queue: SendQueue;
  engine: Engine;
  newComments: number;
  hourRemaining: number;
  /** Posts that had a new comment in this run. */
  hotMedia: Set<string>;
}

/**
 * The highest percent in an X-Business-Use-Case-Usage or X-App-Usage header, or null when the
 * header holds none. Both are JSON; the figures are call_count, total_cputime and total_time (Facebook Login) or call_volume and cpu_time
 * (Instagram Login, seen live 2026-11-16).
 */
export function usagePercent(raw: string): number | null {
  let max: number | null = null;
  const re = /"(call_count|total_cputime|total_time|call_volume|cpu_time)"\s*:\s*(\d+(?:\.\d+)?)/g;
  for (let m = re.exec(raw); m; m = re.exec(raw)) {
    const n = Number(m[2]);
    if (Number.isFinite(n) && (max === null || n > max)) max = n;
  }
  return max;
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
