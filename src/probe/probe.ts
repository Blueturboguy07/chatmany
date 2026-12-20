// The probe: a cheap "is there anything new?" check that runs in plain Worker invocations, so a
// tenant's Durable Object wakes only when there is work (founder, 2026-12-20: scale hosted
// chatmany without waiting for webhooks).
//
// Why: a Durable Object is billed for every second it is awake, and the 15-second Instagram poll
// kept the one active tenant's object awake about 75% of the day (~244,000 GB-s a month, 61% of
// the Workers Paid allowance, for ONE creator). Almost every poll finds nothing. A Worker
// invocation is billed for CPU time only, and a probe is a few milliseconds of CPU around two or
// three Instagram reads, so the waiting costs nothing.
//
// The probe never sends, claims or meters anything. It reads the newest comments of the posts
// with an automation on and the newest DMs, compares them with what the tenant already handled,
// and answers wake / no wake. The object does all real work, under its own serialization, exactly
// as before; a wasted wake costs one poll, a missed one is caught by the object's own backup poll.

import type { IgComment, IgConversation } from "../api/client";
import { InstagramApiError } from "../api/client";
import type { TenantDb } from "../tenant/db";
import { ACTIONABLE_COMMENT_SECONDS, usagePercent } from "../tenant/runner";

export type ProbeMode = "off" | "shadow" | "on";

/** PROBE_MODE: off (default), shadow (probe runs and logs; objects poll as before), on. */
export function probeMode(env: { PROBE_MODE?: string }): ProbeMode {
  const m = (env.PROBE_MODE ?? "").trim().toLowerCase();
  return m === "on" || m === "shadow" ? m : "off";
}

/** PROBE_TENANTS: "*" or unset = every tenant; else a comma list of tenant ids (the slow rollout). */
export function probeCovers(env: { PROBE_TENANTS?: string }, tenantId: string): boolean {
  const list = (env.PROBE_TENANTS ?? "*").trim();
  if (list === "" || list === "*") return true;
  return list.split(",").map((s) => s.trim()).includes(tenantId);
}

/** With the probe on, a tenant's own object still polls this often: the backup for a missed wake. */
export const PROBE_BACKUP_POLL_SECONDS = 120;
// The post rules match the object's own poll (runner.ts DEFAULT_LIMITS), so "on" reads each post
// at least as often as the object did.
/** Up to this many posts with an automation on, every post is read every round. */
export const PROBE_READ_ALL_UP_TO = 4;
/** Posts read every round besides the hot ones, in turn. */
export const PROBE_COLD_PER_ROUND = 3;
/** A post with a new comment in this window is hot: read every round. */
export const PROBE_HOT_SECONDS = 30 * 60;
/** The most hot posts read in one round (newest comment first). */
export const PROBE_MAX_HOT = 8;
/** At or above this share of Instagram's rate limit, the probe stops reading for a while. */
export const PROBE_USAGE_STOP_PERCENT = 80;
/** How long the probe stops after a rate limit or a high usage header. */
export const PROBE_PAUSE_SECONDS = 5 * 60;
/** Comments per post per read. The object's own poll reads 50; the probe only needs the newest. */
export const PROBE_COMMENTS_PER_READ = 25;
/** The same unhandled comments (a DM waiting on a cooldown or the hourly cap) wake at most this often. */
export const PROBE_REWAKE_SECONDS = 120;

const K_HOT = "probe_media_hot";
const K_COLD_IDX = "probe_media_cold_idx";
const K_MSG_AT = "probe_msg_at";
const K_LAST_WAKE = "probe_last_wake";
const K_PAUSE_UNTIL = "probe_pause_until";

export interface ProbeClient {
  getCommentsPage(mediaId: string, limit?: number): Promise<{ comments: IgComment[] }>;
  getConversations(limit?: number): Promise<IgConversation[]>;
  /** Instagram's last rate-limit usage header (InstagramClient sets it). */
  lastUsage?: string | null;
}

export interface ProbeResult {
  wake: boolean;
  /** idle | paused | nothing_new | comments | messages | same_backlog | error | rate_limited | token_rejected */
  reason: string;
  reads: number;
}

export async function probeTenant(deps: {
  db: TenantDb;
  client: ProbeClient;
  igUserId: string | null;
  now?: () => number;
}): Promise<ProbeResult> {
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const t = now();
  const campaigns = await deps.db.getActiveCampaigns();
  if (campaigns.length === 0) return { wake: false, reason: "idle", reads: 0 };

  // Instagram said slow down (a rate limit, or a usage header near the limit): stop reading for a
  // while. The object's own backup poll still runs, with its own cooldown rules.
  if (Number((await deps.db.kvGet(K_PAUSE_UNTIL)) ?? "0") > t) return { wake: false, reason: "paused", reads: 0 };
  const pause = async (): Promise<void> => deps.db.kvSet(K_PAUSE_UNTIL, String(t + PROBE_PAUSE_SECONDS));

  let reads = 0;
  const hot = parseRecord(await deps.db.kvGet(K_HOT));
  for (const [m, at] of Object.entries(hot)) if (t - at > PROBE_HOT_SECONDS) delete hot[m];
  const media = [...new Set(campaigns.map((c) => c.media_id))];
  const chosen = await pickMedia(deps.db, media, hot);

  // Comments: an unhandled comment on a watched post means work.
  const unhandled: string[] = [];
  try {
    const oldest = t - ACTIONABLE_COMMENT_SECONDS;
    for (const mediaId of chosen) {
      reads++;
      const page = await deps.client.getCommentsPage(mediaId, PROBE_COMMENTS_PER_READ);
      const fresh = page.comments.filter((c) => {
        if (!c.id || !c.from?.id || c.from.id === deps.igUserId) return false;
        const at = toUnix(c.timestamp);
        return !(at > 0 && at < oldest);
      });
      if (fresh.length === 0) continue;
      const seen = await deps.db.processedCommentIds(fresh.map((c) => c.id));
      const ids = fresh.filter((c) => !seen.has(c.id)).map((c) => c.id);
      if (ids.length > 0) {
        unhandled.push(...ids);
        hot[mediaId] = t;
      }
    }
  } catch (e) {
    await deps.db.kvSet(K_HOT, JSON.stringify(hot));
    if (e instanceof InstagramApiError && e.isTokenRejected) return { wake: false, reason: "token_rejected", reads };
    if (e instanceof InstagramApiError && e.isRateLimit) {
      await pause();
      return { wake: false, reason: "rate_limited", reads };
    }
    console.warn(`[chatmany] probe: comment read failed (${e instanceof Error ? e.message : String(e)})`);
    return { wake: false, reason: "error", reads };
  }
  await deps.db.kvSet(K_HOT, JSON.stringify(hot));

  // DMs: an inbound message newer than the last one the probe saw means work (follow-up steps,
  // email capture). The first read only sets the mark: what was there before is not new.
  let newMessage = false;
  try {
    reads++;
    const convos = await deps.client.getConversations(20);
    let newest = 0;
    for (const c of convos) {
      for (const m of c.messages?.data ?? []) {
        if (!m.from?.id || m.from.id === deps.igUserId) continue;
        newest = Math.max(newest, toUnix(m.created_time));
      }
    }
    const mark = Number((await deps.db.kvGet(K_MSG_AT)) ?? "0");
    if (newest > mark) {
      await deps.db.kvSet(K_MSG_AT, String(newest));
      newMessage = mark > 0;
    }
  } catch (e) {
    if (e instanceof InstagramApiError && e.isTokenRejected) return { wake: false, reason: "token_rejected", reads };
    if (e instanceof InstagramApiError && e.isRateLimit) {
      await pause();
      return { wake: false, reason: "rate_limited", reads };
    }
    console.warn(`[chatmany] probe: conversation read failed (${e instanceof Error ? e.message : String(e)})`);
  }

  const used = deps.client.lastUsage ? usagePercent(deps.client.lastUsage) : null;
  if (used !== null && used >= PROBE_USAGE_STOP_PERCENT) {
    console.warn(`[chatmany] probe: Instagram use is at ${used}%; the probe stops for ${PROBE_PAUSE_SECONDS} s`);
    await pause();
  }

  if (newMessage) {
    await deps.db.kvSet(K_LAST_WAKE, JSON.stringify({ at: t, sig: signature(unhandled) }));
    return { wake: true, reason: "messages", reads };
  }
  if (unhandled.length === 0) return { wake: false, reason: "nothing_new", reads };

  // The same unhandled comments as the last wake, a moment ago: the object already knows and is
  // waiting on its own clock (cooldown, send pacing, hourly cap). Do not wake it every round.
  const sig = signature(unhandled);
  const last = parseLastWake(await deps.db.kvGet(K_LAST_WAKE));
  if (last && last.sig === sig && t - last.at < PROBE_REWAKE_SECONDS) return { wake: false, reason: "same_backlog", reads };
  await deps.db.kvSet(K_LAST_WAKE, JSON.stringify({ at: t, sig }));
  return { wake: true, reason: "comments", reads };
}

/** Every post when there are few; else the newest hot posts, then PROBE_COLD_PER_ROUND of the others in turn. */
async function pickMedia(db: TenantDb, media: string[], hot: Record<string, number>): Promise<string[]> {
  if (media.length <= PROBE_READ_ALL_UP_TO) return media;
  const hotOnes = media
    .filter((m) => hot[m] !== undefined)
    .sort((a, b) => hot[b]! - hot[a]!)
    .slice(0, PROBE_MAX_HOT);
  const hotSet = new Set(hotOnes);
  const cold = media.filter((m) => !hotSet.has(m)).sort();
  if (cold.length <= PROBE_COLD_PER_ROUND) return [...hotOnes, ...cold];
  const idx = Number((await db.kvGet(K_COLD_IDX)) ?? "0") % cold.length;
  const turn: string[] = [];
  for (let i = 0; i < PROBE_COLD_PER_ROUND; i++) turn.push(cold[(idx + i) % cold.length]!);
  await db.kvSet(K_COLD_IDX, String((idx + PROBE_COLD_PER_ROUND) % cold.length));
  return [...hotOnes, ...turn];
}

function signature(ids: string[]): string {
  return [...ids].sort().slice(0, 50).join(",");
}

function parseRecord(raw: string | null): Record<string, number> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === "object" ? (v as Record<string, number>) : {};
  } catch {
    return {};
  }
}

function parseLastWake(raw: string | null): { at: number; sig: string } | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as { at?: unknown; sig?: unknown };
    return typeof v.at === "number" && typeof v.sig === "string" ? { at: v.at, sig: v.sig } : null;
  } catch {
    return null;
  }
}

function toUnix(ts: string | undefined): number {
  if (!ts) return 0;
  const ms = Date.parse(ts.replace(/([+-]\d{2})(\d{2})$/, "$1:$2"));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}
