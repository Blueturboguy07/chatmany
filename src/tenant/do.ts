// TenantDO — one Durable Object per hosted creator (R30 §3.1, and see the long comment at the
// top of runner.ts for why this object, and not a cheaper host, is the design).
//
// The object owns that tenant's comment queue, send pacing, poll slot, 613 cooldown, backlog
// sweep cursors and usage counters. Everything it does runs through TenantRunner, which
// serializes it: one runner per tenant, always. A viral post can exhaust its own object's run
// budget and nothing else.
//
// Alarms, not crons: each object re-arms its own alarm, so a tenant costs none of the account's
// 250 Cron Triggers, and an alarm that throws is retried for that tenant alone ("at-least-once
// execution ... exponential backoff starting at a 2 second delay ... up to 6 retries").

import { InstagramClient } from "../api/client";
import { refreshLongLivedToken } from "../api/client";
import { McpTikTokClient } from "../api/tiktokMcp";
import { refreshTikTokToken } from "../auth/tiktokOauth";
import type { HostedEnv, NormalizedEvent } from "../types";
import { TenantDb, now } from "./db";
import { TikTokDb, openTikTokTokens, sealTikTokSecret } from "./tiktokDb";
import { TT_KEYS, TikTokRunner } from "./tiktokRunner";
import { BalanceGate, readBalanceState } from "./balance";
import { UsageMeter, readMeterState } from "./metering";

/** Which build this object runs; shown by the /meter diagnostic so a deploy can be confirmed live. */
export const BUILD = "probe-1";
import { K_GRAPH_USAGE, K_LAST_SEND_FAILURE, TenantRunner } from "./runner";
import {
  getTenant,
  patchTenant,
  saveTenantToken,
  tenantAccessToken,
} from "./registry";
import type { TenantRow } from "./registry";
import { PROBE_BACKUP_POLL_SECONDS, probeCovers, probeMode } from "../probe/probe";
import { pollFloorSeconds } from "../probe/ops";

/** Polling cadence for tenants whose webhooks are not live yet, unless the deployment sets one. */
const DEFAULT_POLL_INTERVAL_SECONDS = 90;
/** Floor for a configured cadence: one Graph read per active post per tick, per tenant. */
const MIN_POLL_INTERVAL_SECONDS = 10;

/**
 * Comment webhooks are only delivered to an app with Advanced Access, and Meta's review of that
 * access expects the private reply inside 30 seconds of the comment. Until webhooks are live the
 * poll is the only path, so publik's deployment sets HOSTED_POLL_INTERVAL_SECONDS below 30.
 */
export function pollIntervalSeconds(env: { HOSTED_POLL_INTERVAL_SECONDS?: string }): number {
  const n = Number(env.HOSTED_POLL_INTERVAL_SECONDS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_POLL_INTERVAL_SECONDS;
  return Math.max(MIN_POLL_INTERVAL_SECONDS, Math.floor(n));
}
/**
 * A tenant with no automation switched on, and a tenant whose webhooks are live, are read this
 * often. For the first it is the check that an automation was switched on by a path that did not
 * kick the object; for the second it is the backup for a delivery that Meta did not send.
 */
export const SLOW_POLL_INTERVAL_SECONDS = 5 * 60;
/** Backlog sweep cadence: catches anything that scrolled out of the newest-page window. */
const SWEEP_INTERVAL_SECONDS = 20 * 60;
/** Token refresh check, once a day (a long-lived token must be > 24h old to refresh). */
const REFRESH_INTERVAL_SECONDS = 24 * 60 * 60;
/** Usage flush cadence, matching the meter's own 60s threshold. */
const USAGE_INTERVAL_SECONDS = 60;

const K_NEXT = "next:";
/** The TikTok poll's next-due time. Present only while the tenant has a TikTok account to poll. */
const K_NEXT_TIKTOK = K_NEXT + "tiktok";

/** Default TikTok poll cadence and its floor (HOSTED_TIKTOK_POLL_INTERVAL_SECONDS). */
const DEFAULT_TIKTOK_POLL_INTERVAL_SECONDS = 30;
const MIN_TIKTOK_POLL_INTERVAL_SECONDS = 10;

export function tiktokPollIntervalSeconds(env: { HOSTED_TIKTOK_POLL_INTERVAL_SECONDS?: string }): number {
  const n = Number(env.HOSTED_TIKTOK_POLL_INTERVAL_SECONDS);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIKTOK_POLL_INTERVAL_SECONDS;
  return Math.max(MIN_TIKTOK_POLL_INTERVAL_SECONDS, Math.floor(n));
}

/**
 * What the Instagram runner keeps in this object's storage (runner.ts, and the jobs' next-due
 * times). The Instagram-only disconnect deletes exactly these, plus every `sweep_cursor:` key. The
 * usage meter's queue (usage:*) and the balance answer (balance:*) stay: they are billing, and a
 * queued batch must still reach publik.
 */
const INSTAGRAM_KEYS = [
  "rate_limited_until",
  "rate_limited_streak",
  "last_send_at_ms",
  "paused_credit",
  "sweep_media_idx",
  "media_hot",
  "media_cold_idx",
  "graph_usage",
  "last_send_failure",
  "msg_poll_cursor",
  "token_rejected_at",
  K_NEXT + "poll",
  K_NEXT + "sweep",
  K_NEXT + "usage",
  K_NEXT + "refresh",
];
const INSTAGRAM_KEY_PREFIXES = ["sweep_cursor:"];

/**
 * True when this tenant has (or had) an Instagram side whose jobs the alarm must keep. A tenant
 * still `connecting` with no token never had an Instagram alarm: a TikTok-only tenant.
 */
function instagramKnown(t: TenantRow): boolean {
  return t.status !== "connecting" || t.meta_token_encrypted !== null;
}

export class TenantDO implements DurableObject {
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly env: HostedEnv,
  ) {}

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const tenantId = url.searchParams.get("tenant") ?? "";
    if (!tenantId) return json({ error: "missing tenant" }, 400);

    switch (url.pathname) {
      case "/events": {
        const body = (await req.json()) as { events?: NormalizedEvent[] };
        const parts = await this.parts(tenantId);
        if (!parts) return json({ error: "tenant not connected" }, 409);
        const report = await parts.runner.handleEvents(body.events ?? []);
        await this.arm(tenantId);
        return json({ ok: true, report });
      }
      case "/poll": {
        const parts = await this.parts(tenantId);
        if (!parts) return json({ error: "tenant not connected" }, 409);
        const report = await parts.runner.runPoll();
        await this.arm(tenantId);
        return json({ ok: true, report });
      }
      case "/sweep": {
        const parts = await this.parts(tenantId);
        if (!parts) return json({ error: "tenant not connected" }, 409);
        const report = await parts.runner.runSweep();
        await this.arm(tenantId);
        return json({ ok: true, report });
      }
      case "/subscribe": {
        const ok = await this.subscribeApps(tenantId);
        return json({ ok });
      }
      case "/refresh": {
        const status = await this.refreshToken(tenantId);
        return json({ ok: true, status });
      }
      case "/arm": {
        await this.arm(tenantId);
        return json({ ok: true });
      }
      case "/tiktok/arm": {
        // The cron restarting a TikTok tenant (every minute): add the TikTok job only if it is
        // missing, so the idle tenant's slow cadence and a cooldown keep their times. No
        // Instagram job is made for a TikTok-only tenant.
        if ((await this.ctx.storage.get<number>(K_NEXT_TIKTOK)) === undefined) await this.ctx.storage.put(K_NEXT_TIKTOK, now());
        await this.arm(tenantId, false);
        return json({ ok: true });
      }
      case "/tiktok/kick": {
        // A TikTok automation was saved or switched: read now, not at the end of a slow interval.
        await this.ctx.storage.put(K_NEXT_TIKTOK, now());
        await this.arm(tenantId, false);
        return json({ ok: true });
      }
      case "/tiktok/connected": {
        // A (re)connect: a fresh token, so the old auth-failure count and forced refresh go.
        await this.tiktokExclusive(async () => {
          await this.ctx.storage.delete([TT_KEYS.authFailures, TT_KEYS.forceRefresh]);
          await this.ctx.storage.put(K_NEXT_TIKTOK, now());
        });
        await this.arm(tenantId, false);
        return json({ ok: true });
      }
      case "/tiktok/forget": {
        // TikTok disconnected: wait for a run in progress, then forget its cursors, cooldown and
        // schedule. Instagram is untouched.
        await this.tiktokExclusive(() => this.forgetTikTok());
        await this.arm(tenantId, false);
        return json({ ok: true });
      }
      case "/tiktok/poll": {
        const tenant = await getTenant(this.env.DB, tenantId);
        if (!tenant) return json({ error: "unknown tenant" }, 404);
        const report = await this.runTikTok(tenant);
        return json({ ok: true, report });
      }
      case "/tiktok/refresh": {
        // The Worker's media and status routes need a live token. Only this object refreshes, one
        // at a time: two refreshes of one rotating refresh token could lock the account out.
        const tenant = await getTenant(this.env.DB, tenantId);
        if (!tenant) return json({ error: "unknown tenant" }, 404);
        const status = await this.tiktokExclusive(async () => {
          const tt = await this.tiktokRunner(tenant);
          if (tt === "none") return "not_connected";
          if (tt === "needs_reconnect") return "needs_reconnect";
          return await tt.ensureFresh();
        });
        return json({ ok: true, status });
      }
      case "/instagram/forget": {
        // The Instagram-only disconnect (the tenant keeps TikTok). Report the usage still pending,
        // like /retire, then forget only what the Instagram runner keeps. The object is not
        // retired: the TikTok poll still needs its alarm.
        let flushed = false;
        try {
          const parts = await this.parts(tenantId);
          if (parts) {
            await parts.runner.flushUsage(true);
            flushed = true;
          }
        } catch (e) {
          console.warn(`[chatmany] ${tenantId}: usage flush before the Instagram disconnect failed (${e instanceof Error ? e.message : String(e)})`);
        }
        await this.forgetInstagram();
        await this.arm(tenantId, false);
        return json({ ok: true, flushed });
      }
      case "/kick": {
        // An automation was saved or switched on: read now, not at the end of a slow interval.
        await this.ctx.storage.put(K_NEXT + "poll", now());
        await this.arm(tenantId);
        return json({ ok: true });
      }
      case "/retire": {
        // The tenant is about to be erased (disconnect, or Meta's data deletion). Report the usage
        // still pending so the creator's bill is complete, then forget everything this object
        // holds: the queue, the pacing clock, the cursors and the alarm. Best effort: a failure
        // here never blocks the erase.
        let flushed = false;
        try {
          const parts = await this.parts(tenantId);
          if (parts) {
            await parts.runner.flushUsage(true);
            flushed = true;
          }
        } catch (e) {
          console.warn(`[chatmany] ${tenantId}: final usage flush failed (${e instanceof Error ? e.message : String(e)})`);
        }
        await this.ctx.storage.deleteAlarm();
        await this.ctx.storage.deleteAll();
        return json({ ok: true, flushed });
      }
      case "/meter": {
        // Operator diagnostic (GET /hosted/tenants/:id/meter, admin token): what this object's
        // meter and balance gate hold, and how their last calls to publik went. No secret: the
        // config is reported as present or missing, the publik address in full (it is public).
        const tenant = await getTenant(this.env.DB, tenantId);
        return json({
          ok: true,
          build: BUILD,
          now: now(),
          config: {
            endpoint: this.env.PUBLIK_API_BASE ?? null,
            ingest_token: this.env.INFRA_INGEST_TOKEN ? "set" : "missing",
            publik_user_id: tenant?.publik_user_id ? "set" : "missing",
          },
          next: {
            poll: (await this.ctx.storage.get<number>(K_NEXT + "poll")) ?? null,
            usage: (await this.ctx.storage.get<number>(K_NEXT + "usage")) ?? null,
            alarm: await this.ctx.storage.getAlarm(),
          },
          graph_usage: (await this.ctx.storage.get(K_GRAPH_USAGE)) ?? null,
          last_send_failure: (await this.ctx.storage.get(K_LAST_SEND_FAILURE)) ?? null,
          cooldown_until: (await this.ctx.storage.get("rate_limited_until")) ?? null,
          media_hot: (await this.ctx.storage.get("media_hot")) ?? null,
          meter: await readMeterState(this.ctx.storage),
          balance: await readBalanceState(this.ctx.storage),
          tiktok: {
            next: (await this.ctx.storage.get<number>(K_NEXT_TIKTOK)) ?? null,
            interval: tiktokPollIntervalSeconds(this.env),
            cooldown_until: (await this.ctx.storage.get(TT_KEYS.cooldownUntil)) ?? null,
            cooldown_streak: (await this.ctx.storage.get(TT_KEYS.cooldownStreak)) ?? null,
            auth_failures: (await this.ctx.storage.get(TT_KEYS.authFailures)) ?? null,
            last_failure: (await this.ctx.storage.get(TT_KEYS.lastFailure)) ?? null,
            watermarks: (await this.ctx.storage.get(TT_KEYS.watermarks)) ?? null,
          },
        });
      }
      case "/status": {
        const parts = await this.parts(tenantId);
        return json({
          ok: true,
          connected: parts !== null,
          paused_credit: parts ? await parts.runner.isPausedForCredit() : null,
          cooldown_until: parts ? await parts.runner.cooldownUntil() : null,
        });
      }
      default:
        return json({ error: "not found" }, 404);
    }
  }

  /**
   * One alarm drives every scheduled job for this tenant. Each job stores its own next-due time;
   * the alarm fires for whichever is due, runs it, and re-arms for the earliest remaining.
   */
  async alarm(): Promise<void> {
    const tenantId = (await this.ctx.storage.get<string>("tenant_id")) ?? "";
    if (!tenantId) return;
    const tenant = await getTenant(this.env.DB, tenantId);
    if (!tenant) return;
    const tiktokAt = await this.ctx.storage.get<number>(K_NEXT_TIKTOK);
    if (tenant.status === "disconnected" && tiktokAt === undefined) return;

    const t = now();
    const due = async (job: string, interval: number): Promise<boolean> => {
      const at = (await this.ctx.storage.get<number>(K_NEXT + job)) ?? 0;
      if (at > t) return false;
      await this.ctx.storage.put(K_NEXT + job, t + interval);
      return true;
    };

    // Instagram: exactly as before. A TikTok-only tenant (never connected to Instagram) has no
    // Instagram job and skips this block.
    const instagram = tenant.status !== "disconnected" && instagramKnown(tenant);
    if (instagram) {
      const parts = await this.parts(tenantId);
      if (parts) {
        // With the probe on for this tenant (src/probe), the probe watches every few seconds from a
        // plain Worker and wakes this object only for work; the object's own poll is the backup.
        const probed = probeMode(this.env) === "on" && probeCovers(this.env, tenantId);
        const base = tenant.mode !== "polling" ? SLOW_POLL_INTERVAL_SECONDS : probed ? PROBE_BACKUP_POLL_SECONDS : pollIntervalSeconds(this.env);
        const pollEvery = Math.max(base, await pollFloorSeconds(this.env.DB));
        if (await due("poll", pollEvery)) {
          const report = await parts.runner.runPoll();
          // Nothing switched on: wait longer. Saving an automation kicks the object (/kick).
          // A refused token: also wait longer, every read fails until the creator connects again.
          if (report.idle || report.tokenRejected) await this.ctx.storage.put(K_NEXT + "poll", t + SLOW_POLL_INTERVAL_SECONDS);
        }
        if (await due("sweep", SWEEP_INTERVAL_SECONDS)) await parts.runner.runSweep();
        if (await due("usage", USAGE_INTERVAL_SECONDS)) await parts.runner.flushUsage(true);
      }
      if (await due("refresh", REFRESH_INTERVAL_SECONDS)) await this.refreshToken(tenantId);
    } else if ((await this.ctx.storage.get<number>(K_NEXT + "poll")) !== undefined) {
      // Instagram was disconnected while a run was in flight and left its jobs behind: drop them,
      // so the alarm keeps only the TikTok time.
      await this.forgetInstagram();
    }

    // TikTok: its own next-due time, after the Instagram work. A failure here never fails the
    // alarm (an alarm that throws is retried, and that would run the Instagram jobs again).
    if (tiktokAt !== undefined && tiktokAt <= t) await this.tiktokJob(tenant, t);

    await this.arm(tenantId, instagram);
  }

  /** The TikTok poll as an alarm job: run it, then set its next time (or drop it). */
  private async tiktokJob(tenant: TenantRow, t: number): Promise<void> {
    try {
      const report = await this.runTikTok(tenant);
      if (report === "none") {
        await this.forgetTikTok();
        return;
      }
      if (report === "needs_reconnect" || report.stop) {
        // Stop polling until the creator connects again (/tiktok/connected on connect).
        await this.ctx.storage.delete(K_NEXT_TIKTOK);
        return;
      }
      const every = report.idle ? SLOW_POLL_INTERVAL_SECONDS : tiktokPollIntervalSeconds(this.env);
      await this.ctx.storage.put(K_NEXT_TIKTOK, t + every);
    } catch (e) {
      console.warn(`[chatmany] ${tenant.tenant_id}: TikTok poll failed (${e instanceof Error ? e.message : String(e)})`);
      await this.ctx.storage.put(K_NEXT_TIKTOK, t + tiktokPollIntervalSeconds(this.env));
    }
  }

  private async runTikTok(tenant: TenantRow) {
    return await this.tiktokExclusive(async () => {
      const tt = await this.tiktokRunner(tenant);
      if (tt === "none" || tt === "needs_reconnect") return tt;
      return await tt.runPoll();
    });
  }

  /** One TikTok run at a time in this object, whatever asked for it (alarm, admin poll, refresh). */
  private tiktokChain: Promise<unknown> = Promise.resolve();
  private tiktokExclusive<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tiktokChain.then(fn, fn);
    this.tiktokChain = next.catch(() => undefined);
    return next;
  }

  /** This tenant's TikTok runner, or why there is none. */
  private async tiktokRunner(tenant: TenantRow): Promise<TikTokRunner | "none" | "needs_reconnect"> {
    const tenantId = tenant.tenant_id;
    const ttdb = new TikTokDb(this.env.DB, tenantId);
    const account = await ttdb.getAccount();
    if (!account) return "none";
    if (account.status === "needs_reconnect") return "needs_reconnect";
    const env = this.env;
    const clientId = env.TIKTOK_CLIENT_ID;
    const storage = this.ctx.storage;
    return new TikTokRunner({
      tenantId,
      db: ttdb,
      usage: new TenantDb(env.DB, tenantId),
      storage,
      accountKey: account.tiktok_user_id,
      status: account.status,
      tokens: {
        read: async () => {
          const row = await ttdb.getAccount();
          return row ? await openTikTokTokens(env, row) : null;
        },
        write: async (tk) => {
          await ttdb.saveTokens({
            access_token_enc: await sealTikTokSecret(env, tenantId, "access", tk.accessToken),
            refresh_token_enc: await sealTikTokSecret(env, tenantId, "refresh", tk.refreshToken),
            access_expires_at: tk.accessExpiresAt,
            refresh_expires_at: tk.refreshExpiresAt,
            scope: tk.scope ?? null,
          });
        },
      },
      ...(clientId ? { refresh: (refreshToken: string) => refreshTikTokToken({ clientId, refreshToken }) } : {}),
      client: (token) => new McpTikTokClient(token),
      // The same publik wallet answer the Instagram side uses (balance.ts); either side's "empty"
      // stops TikTok replies too.
      balance: new BalanceGate({
        publikUserId: tenant.publik_user_id,
        storage,
        endpoint: env.PUBLIK_API_BASE,
        token: env.INFRA_INGEST_TOKEN,
      }),
      pausedForCredit: async () => tenant.status === "paused_credit" || (await storage.get<boolean>("paused_credit")) === true,
      onStatus: async (status, reason) => {
        await ttdb.patchAccount({ status, paused_reason: reason });
      },
      onProfile: async (p) => {
        await ttdb.patchAccount({
          ...(p.username ? { username: p.username } : {}),
          ...(p.displayName ? { display_name: p.displayName } : {}),
          ...(p.isBusinessAccount !== null ? { is_business_account: p.isBusinessAccount ? 1 : 0 } : {}),
        });
      },
    });
  }

  /** Delete every TikTok key of this object (cursors, cooldown, schedule). */
  private async forgetTikTok(): Promise<void> {
    await this.ctx.storage.delete([K_NEXT_TIKTOK, ...Object.values(TT_KEYS)]);
  }

  /** Delete what the Instagram runner keeps; TikTok keys, the meter queue and the balance stay. */
  private async forgetInstagram(): Promise<void> {
    const keys = [...INSTAGRAM_KEYS];
    for (const prefix of INSTAGRAM_KEY_PREFIXES) {
      const found = await this.ctx.storage.list({ prefix });
      keys.push(...found.keys());
    }
    for (let i = 0; i < keys.length; i += 128) await this.ctx.storage.delete(keys.slice(i, i + 128));
  }

  /**
   * Re-arm for the earliest scheduled job. Cheap and idempotent. `createInstagramJobs` false (the
   * TikTok routes, a TikTok-only tenant) keeps the Instagram jobs that exist but makes none.
   */
  private async arm(tenantId: string, createInstagramJobs = true): Promise<void> {
    await this.ctx.storage.put("tenant_id", tenantId);
    const t = now();
    const jobs: Array<[string, number]> = [
      ["poll", pollIntervalSeconds(this.env)],
      ["sweep", SWEEP_INTERVAL_SECONDS],
      ["usage", USAGE_INTERVAL_SECONDS],
      ["refresh", REFRESH_INTERVAL_SECONDS],
    ];
    let earliest = Number.MAX_SAFE_INTEGER;
    for (const [job, interval] of jobs) {
      let at = await this.ctx.storage.get<number>(K_NEXT + job);
      if (at === undefined) {
        if (!createInstagramJobs) continue;
        at = t + interval;
        await this.ctx.storage.put(K_NEXT + job, at);
      }
      earliest = Math.min(earliest, at);
    }
    const tiktokAt = await this.ctx.storage.get<number>(K_NEXT_TIKTOK);
    if (tiktokAt !== undefined) earliest = Math.min(earliest, tiktokAt);
    if (earliest === Number.MAX_SAFE_INTEGER) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    await this.ctx.storage.setAlarm(Math.max(t + 1, earliest) * 1000);
  }

  /** Build this tenant's runner, or null when it has no usable token. */
  private async parts(tenantId: string): Promise<{ tenant: TenantRow; runner: TenantRunner } | null> {
    const tenant = await getTenant(this.env.DB, tenantId);
    if (!tenant) return null;
    const token = await tenantAccessToken(this.env, tenant);
    if (!token) return null;
    if (tenant.meta_token_expires_at !== null && tenant.meta_token_expires_at <= now()) {
      console.warn(`[chatmany] ${tenantId}: token lapsed; the creator must reconnect`);
      return null;
    }
    const db = new TenantDb(this.env.DB, tenantId);
    const client = new InstagramClient(token, this.env.GRAPH_VERSION, tenant.ig_user_id ?? "me");
    const meter = new UsageMeter({
      tenantId,
      publikUserId: tenant.publik_user_id,
      storage: this.ctx.storage,
      db,
      endpoint: this.env.PUBLIK_API_BASE,
      token: this.env.INFRA_INGEST_TOKEN,
    });
    // publik's wallet decides whether this tenant may send (balance.ts). Same address and token as
    // the usage flush; with either unset the gate never pauses anything.
    const balance = new BalanceGate({
      publikUserId: tenant.publik_user_id,
      storage: this.ctx.storage,
      endpoint: this.env.PUBLIK_API_BASE,
      token: this.env.INFRA_INGEST_TOKEN,
    });
    const runner = new TenantRunner({
      tenantId,
      db,
      storage: this.ctx.storage,
      client,
      meter,
      balance,
      igUserId: tenant.ig_user_id,
      onStatus: async (status, reason) => {
        await patchTenant(this.env.DB, tenantId, { status, paused_reason: reason });
      },
    });
    return { tenant, runner };
  }

  /**
   * Turn webhook deliveries on for this tenant. Meta requires it explicitly — "Your app must
   * enable subscriptions by sending a POST request to the /me/subscribed_apps endpoint" — and no
   * call to it existed anywhere in this repo, which is why the deployed Worker has always run on
   * polling (`/health` reports mode: polling to this day).
   */
  private async subscribeApps(tenantId: string): Promise<boolean> {
    const tenant = await getTenant(this.env.DB, tenantId);
    if (!tenant) return false;
    const token = await tenantAccessToken(this.env, tenant);
    if (!token) return false;
    const url = new URL(`https://graph.instagram.com/${this.env.GRAPH_VERSION}/me/subscribed_apps`);
    url.searchParams.set("subscribed_fields", "comments,messages");
    url.searchParams.set("access_token", token);
    try {
      const res = await fetch(url.toString(), { method: "POST", signal: AbortSignal.timeout(10_000) });
      if (!res.ok) {
        console.warn(`[chatmany] ${tenantId}: subscribed_apps returned ${res.status}`);
        return false;
      }
      // mode flips to 'webhook' only when a signed delivery actually arrives (routes/hosted.ts),
      // so an account whose webhooks never fire keeps being polled instead of going quiet.
      return true;
    } catch (e) {
      console.warn(`[chatmany] ${tenantId}: subscribed_apps failed (${e instanceof Error ? e.message : String(e)})`);
      return false;
    }
  }

  /**
   * Daily token refresh for this tenant. A long-lived token must be >24h old and unexpired;
   * refreshing extends it ~60 days. The creator is emailed by publik 7 days before expiry.
   */
  private async refreshToken(tenantId: string): Promise<string> {
    const tenant = await getTenant(this.env.DB, tenantId);
    if (!tenant) return "no_tenant";
    const token = await tenantAccessToken(this.env, tenant);
    if (!token) return "no_auth";
    const t = now();
    const expiresAt = tenant.meta_token_expires_at ?? 0;
    if (expiresAt <= t) {
      await patchTenant(this.env.DB, tenantId, {
        status: "paused_meta",
        paused_reason: "Instagram connection expired — reconnect to resume",
      });
      return "expired";
    }
    if (expiresAt - t > 30 * 86400) return "skipped";
    const lastSet = tenant.token_refreshed_at ?? expiresAt - 60 * 86400;
    if (t - lastSet < 86400 + 3600) return "too_new";
    try {
      const { access_token, expires_in } = await refreshLongLivedToken(this.env.GRAPH_VERSION, token);
      await saveTenantToken(this.env, tenantId, access_token, now() + expires_in);
      return "refreshed";
    } catch (e) {
      console.warn(`[chatmany] ${tenantId}: token refresh failed (${e instanceof Error ? e.message : String(e)})`);
      return "error";
    }
  }
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}
