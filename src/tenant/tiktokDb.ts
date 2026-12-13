// TikTokDb — the one place any query touches TikTok rows (schema/0008_tiktok.sql).
//
// The same rules as TenantDb (src/tenant/db.ts): every statement binds tenant_id, every table's
// primary key and hot index start with tenant_id, so no query can read another tenant's rows.
// The Instagram tables are never written here, except two narrow, prefixed uses of shared ledgers:
// `send_claims` keys that start with "tt:" (the claim before a TikTok reply) and `usage_monthly`
// through TenantDb.addUsage (TikTok units, local only).
//
// The few functions at the bottom that read across tenants (one tenant per TikTok account, the
// cron fan-out, the expired-state purge) are module functions, named as such, like registry.ts.

import { decryptSecret, encryptSecret } from "./crypto";
import { now } from "./db";
import { validateTikTokCampaign } from "../config";
import type { HostedEnv, TikTokCampaign } from "../types";

export type TikTokStatus = "active" | "needs_reconnect" | "paused_credit";

export interface TikTokAccountRow {
  tenant_id: string;
  tiktok_user_id: string;
  username: string | null;
  display_name: string | null;
  is_business_account: number | null;
  access_token_enc: string;
  refresh_token_enc: string;
  access_expires_at: number;
  refresh_expires_at: number;
  scope: string | null;
  status: TikTokStatus;
  paused_reason: string | null;
  token_refreshed_at: number | null;
  connected_at: number;
  updated_at: number;
}

export interface TikTokCampaignItem {
  campaign: TikTokCampaign;
  active: boolean;
  archived: boolean;
  updated_at: number;
}

export interface TikTokPersonRow {
  campaign_id: string;
  commenter_id: string;
  username: string | null;
  comment_id: string;
  reply_id: string | null;
  created_at: number;
  updated_at: number;
}

export type TikTokEventType = "comment_matched" | "reply_posted" | "reply_unclear";
export type TikTokCommentOutcome = "no_match" | "replied" | "already_answered" | "unclear" | "refused";

/** A PKCE row lives this long. */
export const OAUTH_STATE_SECONDS = 15 * 60;

/** The prefix of every TikTok key in the shared send_claims table. */
export const TT_CLAIM_PREFIX = "tt:";

/** The claim for one reply: one per person per automation. */
export function replyClaimKey(campaignId: string, personId: string): string {
  return `${TT_CLAIM_PREFIX}reply:${campaignId}:${personId}`;
}

/** Tables a TikTok disconnect or a tenant erase clears (with the tt: claims). */
export const TIKTOK_TABLES = [
  "tiktok_campaigns",
  "tiktok_comments",
  "tiktok_people",
  "tiktok_events",
  "tiktok_oauth_states",
  "tiktok_accounts",
] as const;

export class TikTokDb {
  constructor(
    private readonly db: D1Database,
    readonly tenantId: string,
  ) {
    if (!tenantId) throw new Error("TikTokDb requires a tenant id");
  }

  // ---- account ----

  async getAccount(): Promise<TikTokAccountRow | null> {
    return await this.db.prepare("SELECT * FROM tiktok_accounts WHERE tenant_id = ?").bind(this.tenantId).first<TikTokAccountRow>();
  }

  /** Connect (or reconnect) this tenant's TikTok account. Status goes back to active. */
  async saveAccount(a: {
    tiktok_user_id: string;
    username: string | null;
    display_name: string | null;
    is_business_account: boolean | null;
    access_token_enc: string;
    refresh_token_enc: string;
    access_expires_at: number;
    refresh_expires_at: number;
    scope: string | null;
  }): Promise<void> {
    const ts = now();
    await this.db
      .prepare(
        `INSERT INTO tiktok_accounts
           (tenant_id, tiktok_user_id, username, display_name, is_business_account, access_token_enc, refresh_token_enc,
            access_expires_at, refresh_expires_at, scope, status, paused_reason, token_refreshed_at, connected_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?)
         ON CONFLICT(tenant_id) DO UPDATE SET
           tiktok_user_id = excluded.tiktok_user_id,
           username = excluded.username,
           display_name = excluded.display_name,
           is_business_account = excluded.is_business_account,
           access_token_enc = excluded.access_token_enc,
           refresh_token_enc = excluded.refresh_token_enc,
           access_expires_at = excluded.access_expires_at,
           refresh_expires_at = excluded.refresh_expires_at,
           scope = excluded.scope,
           status = 'active',
           paused_reason = NULL,
           token_refreshed_at = excluded.token_refreshed_at,
           connected_at = excluded.connected_at,
           updated_at = excluded.updated_at`,
      )
      .bind(
        this.tenantId,
        a.tiktok_user_id,
        a.username,
        a.display_name,
        a.is_business_account === null ? null : a.is_business_account ? 1 : 0,
        a.access_token_enc,
        a.refresh_token_enc,
        a.access_expires_at,
        a.refresh_expires_at,
        a.scope,
        ts,
        ts,
        ts,
      )
      .run();
  }

  /** Store a refreshed pair. The refresh token may have rotated; the caller passes the one to keep. */
  async saveTokens(t: {
    access_token_enc: string;
    refresh_token_enc: string;
    access_expires_at: number;
    refresh_expires_at: number;
    scope?: string | null;
  }): Promise<void> {
    const ts = now();
    await this.db
      .prepare(
        `UPDATE tiktok_accounts SET access_token_enc = ?, refresh_token_enc = ?, access_expires_at = ?,
           refresh_expires_at = ?, scope = COALESCE(?, scope), token_refreshed_at = ?, updated_at = ?
         WHERE tenant_id = ?`,
      )
      .bind(t.access_token_enc, t.refresh_token_enc, t.access_expires_at, t.refresh_expires_at, t.scope ?? null, ts, ts, this.tenantId)
      .run();
  }

  async patchAccount(
    patch: Partial<Pick<TikTokAccountRow, "username" | "display_name" | "is_business_account" | "status" | "paused_reason">>,
  ): Promise<void> {
    const cols = Object.keys(patch);
    if (cols.length === 0) return;
    const sets = cols.map((c) => `${c} = ?`).join(", ");
    const binds = cols.map((c) => (patch as Record<string, unknown>)[c]);
    await this.db
      .prepare(`UPDATE tiktok_accounts SET ${sets}, updated_at = ? WHERE tenant_id = ?`)
      .bind(...binds, now(), this.tenantId)
      .run();
  }

  // ---- PKCE states ----

  async putOAuthState(stateHash: string, verifierEnc: string, redirectUri: string, ttlSeconds = OAUTH_STATE_SECONDS): Promise<void> {
    const ts = now();
    await this.db
      .prepare(
        `INSERT OR REPLACE INTO tiktok_oauth_states (tenant_id, state_hash, verifier_enc, redirect_uri, created_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(this.tenantId, stateHash, verifierEnc, redirectUri, ts, ts + ttlSeconds)
      .run();
  }

  /**
   * Take a state: single use. The row is deleted whether or not it is still valid, and only the
   * caller whose DELETE removed it gets it back, so two exchanges of one state cannot both pass.
   * Null when there is no such row, it expired, or another caller took it first.
   */
  async takeOAuthState(stateHash: string): Promise<{ verifier_enc: string; redirect_uri: string } | null> {
    const row = await this.db
      .prepare("SELECT verifier_enc, redirect_uri, expires_at FROM tiktok_oauth_states WHERE tenant_id = ? AND state_hash = ?")
      .bind(this.tenantId, stateHash)
      .first<{ verifier_enc: string; redirect_uri: string; expires_at: number }>();
    if (!row) return null;
    const del = await this.db
      .prepare("DELETE FROM tiktok_oauth_states WHERE tenant_id = ? AND state_hash = ?")
      .bind(this.tenantId, stateHash)
      .run();
    if (Number(del.meta?.changes ?? 0) === 0) return null;
    if (row.expires_at <= now()) return null;
    return { verifier_enc: row.verifier_enc, redirect_uri: row.redirect_uri };
  }

  // ---- automations ----

  async hasCampaign(campaignId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS x FROM tiktok_campaigns WHERE tenant_id = ? AND campaign_id = ?")
      .bind(this.tenantId, campaignId)
      .first();
    return row !== null;
  }

  async getCampaign(campaignId: string): Promise<TikTokCampaign | null> {
    const row = await this.db
      .prepare("SELECT config_json FROM tiktok_campaigns WHERE tenant_id = ? AND campaign_id = ?")
      .bind(this.tenantId, campaignId)
      .first<{ config_json: string }>();
    if (!row) return null;
    try {
      return validateTikTokCampaign(JSON.parse(row.config_json));
    } catch {
      return null;
    }
  }

  /** Switched on and not archived, oldest first (the first match answers a comment). */
  async getActiveCampaigns(): Promise<TikTokCampaign[]> {
    const rows = await this.db
      .prepare(
        "SELECT config_json FROM tiktok_campaigns WHERE tenant_id = ? AND active = 1 AND archived_at IS NULL ORDER BY created_at, campaign_id",
      )
      .bind(this.tenantId)
      .all<{ config_json: string }>();
    const out: TikTokCampaign[] = [];
    for (const r of rows.results ?? []) {
      try {
        out.push(validateTikTokCampaign(JSON.parse(r.config_json)));
      } catch {
        // skip a malformed row rather than stop the poll
      }
    }
    return out;
  }

  async getAllCampaigns(opts: { archived?: boolean } = {}): Promise<TikTokCampaignItem[]> {
    const where = opts.archived ? "archived_at IS NOT NULL" : "archived_at IS NULL";
    const rows = await this.db
      .prepare(
        `SELECT config_json, active, updated_at, archived_at FROM tiktok_campaigns
         WHERE tenant_id = ? AND ${where} ORDER BY updated_at DESC`,
      )
      .bind(this.tenantId)
      .all<{ config_json: string; active: number; updated_at: number; archived_at: number | null }>();
    const out: TikTokCampaignItem[] = [];
    for (const r of rows.results ?? []) {
      try {
        out.push({
          campaign: validateTikTokCampaign(JSON.parse(r.config_json)),
          active: r.active === 1,
          archived: r.archived_at != null,
          updated_at: r.updated_at,
        });
      } catch {
        // skip malformed
      }
    }
    return out;
  }

  async upsertCampaign(campaign: TikTokCampaign, active = true): Promise<void> {
    const ts = now();
    await this.db
      .prepare(
        `INSERT INTO tiktok_campaigns (tenant_id, campaign_id, video_id, config_json, active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, campaign_id) DO UPDATE SET
           video_id = excluded.video_id,
           config_json = excluded.config_json,
           active = excluded.active,
           updated_at = excluded.updated_at`,
      )
      .bind(this.tenantId, campaign.campaign_id, campaign.media_id, JSON.stringify(campaign), active ? 1 : 0, ts, ts)
      .run();
  }

  async setCampaignActive(campaignId: string, active: boolean): Promise<void> {
    await this.db
      .prepare("UPDATE tiktok_campaigns SET active = ?, updated_at = ? WHERE tenant_id = ? AND campaign_id = ?")
      .bind(active ? 1 : 0, now(), this.tenantId, campaignId)
      .run();
  }

  async setCampaignArchived(campaignId: string, archived: boolean): Promise<void> {
    await this.db
      .prepare("UPDATE tiktok_campaigns SET archived_at = ?, updated_at = ? WHERE tenant_id = ? AND campaign_id = ?")
      .bind(archived ? now() : null, now(), this.tenantId, campaignId)
      .run();
  }

  /**
   * Delete an automation and its people, events, handled-comment rows and claims. A new automation
   * with the same id then starts clean (its own `since` keeps older comments out).
   */
  async deleteCampaign(campaignId: string): Promise<void> {
    const [lo, hi] = claimRange(`${TT_CLAIM_PREFIX}reply:${campaignId}:`);
    await this.db.batch([
      this.db.prepare("DELETE FROM tiktok_campaigns WHERE tenant_id = ? AND campaign_id = ?").bind(this.tenantId, campaignId),
      this.db.prepare("DELETE FROM tiktok_people WHERE tenant_id = ? AND campaign_id = ?").bind(this.tenantId, campaignId),
      this.db.prepare("DELETE FROM tiktok_events WHERE tenant_id = ? AND campaign_id = ?").bind(this.tenantId, campaignId),
      this.db.prepare("DELETE FROM tiktok_comments WHERE tenant_id = ? AND campaign_id = ?").bind(this.tenantId, campaignId),
      this.db.prepare("DELETE FROM send_claims WHERE tenant_id = ? AND key >= ? AND key < ?").bind(this.tenantId, lo, hi),
    ]);
  }

  // ---- handled comments ----

  /** Which of these comment ids were handled already. One query per 90 ids (D1: 100 binds). */
  async processedCommentIds(ids: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    for (let i = 0; i < ids.length; i += 90) {
      const chunk = ids.slice(i, i + 90);
      if (chunk.length === 0) continue;
      const rows = await this.db
        .prepare(`SELECT comment_id FROM tiktok_comments WHERE tenant_id = ? AND comment_id IN (${chunk.map(() => "?").join(",")})`)
        .bind(this.tenantId, ...chunk)
        .all<{ comment_id: string }>();
      for (const r of rows.results ?? []) out.add(r.comment_id);
    }
    return out;
  }

  async markCommentsProcessed(
    rows: Array<{ commentId: string; videoId: string; commenterId: string | null; campaignId: string; outcome: TikTokCommentOutcome }>,
  ): Promise<void> {
    if (rows.length === 0) return;
    const ts = now();
    await this.db.batch(
      rows.map((r) =>
        this.db
          .prepare(
            `INSERT OR IGNORE INTO tiktok_comments (tenant_id, comment_id, video_id, commenter_id, campaign_id, outcome, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(this.tenantId, r.commentId, r.videoId, r.commenterId, r.campaignId, r.outcome, ts),
      ),
    );
  }

  // ---- claims (shared send_claims table, "tt:" keys only) ----

  async claimReply(key: string): Promise<boolean> {
    if (!key.startsWith(TT_CLAIM_PREFIX)) throw new Error("a TikTok claim key must start with tt:");
    const res = await this.db
      .prepare("INSERT OR IGNORE INTO send_claims (tenant_id, key, created_at) VALUES (?, ?, ?)")
      .bind(this.tenantId, key, now())
      .run();
    return Number(res.meta?.changes ?? 0) > 0;
  }

  /** Release a claim: only when TikTok clearly refused the reply (nothing was posted). */
  async releaseReply(key: string): Promise<void> {
    if (!key.startsWith(TT_CLAIM_PREFIX)) throw new Error("a TikTok claim key must start with tt:");
    await this.db.prepare("DELETE FROM send_claims WHERE tenant_id = ? AND key = ?").bind(this.tenantId, key).run();
  }

  // ---- people ----

  async hasPerson(campaignId: string, commenterId: string): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS x FROM tiktok_people WHERE tenant_id = ? AND campaign_id = ? AND commenter_id = ?")
      .bind(this.tenantId, campaignId, commenterId)
      .first();
    return row !== null;
  }

  async recordReply(p: { campaignId: string; commenterId: string; username: string | null; commentId: string; replyId: string | null }): Promise<void> {
    const ts = now();
    await this.db
      .prepare(
        `INSERT INTO tiktok_people (tenant_id, campaign_id, commenter_id, username, comment_id, reply_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, campaign_id, commenter_id) DO UPDATE SET
           username = COALESCE(excluded.username, tiktok_people.username),
           comment_id = excluded.comment_id,
           reply_id = excluded.reply_id,
           updated_at = excluded.updated_at`,
      )
      .bind(this.tenantId, p.campaignId, p.commenterId, p.username, p.commentId, p.replyId, ts, ts)
      .run();
  }

  async listPeople(campaignId: string | null, limit = 500): Promise<TikTokPersonRow[]> {
    const rows = campaignId
      ? await this.db
          .prepare("SELECT * FROM tiktok_people WHERE tenant_id = ? AND campaign_id = ? ORDER BY updated_at DESC LIMIT ?")
          .bind(this.tenantId, campaignId, limit)
          .all<TikTokPersonRow>()
      : await this.db
          .prepare("SELECT * FROM tiktok_people WHERE tenant_id = ? ORDER BY updated_at DESC LIMIT ?")
          .bind(this.tenantId, limit)
          .all<TikTokPersonRow>();
    return rows.results ?? [];
  }

  // ---- events ----

  async logEvents(entries: Array<{ campaignId: string; type: TikTokEventType; commenterId: string | null }>): Promise<void> {
    if (entries.length === 0) return;
    const ts = now();
    await this.db.batch(
      entries.map((e) =>
        this.db
          .prepare("INSERT INTO tiktok_events (tenant_id, campaign_id, commenter_id, type, created_at) VALUES (?, ?, ?, ?, ?)")
          .bind(this.tenantId, e.campaignId, e.commenterId, e.type, ts),
      ),
    );
  }

  /** This tenant's count of these event types since a time (the hourly reply cap). Index range per type. */
  async countEvents(types: TikTokEventType[], sinceTs: number): Promise<number> {
    let n = 0;
    for (const type of types) {
      const row = await this.db
        .prepare("SELECT COUNT(*) AS n FROM tiktok_events WHERE tenant_id = ? AND type = ? AND created_at >= ?")
        .bind(this.tenantId, type, sinceTs)
        .first<{ n: number }>();
      n += Number(row?.n ?? 0);
    }
    return n;
  }

  async eventCountsByType(campaignId: string | null, sinceTs: number): Promise<Record<TikTokEventType, number>> {
    const base: Record<TikTokEventType, number> = { comment_matched: 0, reply_posted: 0, reply_unclear: 0 };
    const rows = campaignId
      ? await this.db
          .prepare(
            "SELECT type, COUNT(*) AS n FROM tiktok_events WHERE tenant_id = ? AND campaign_id = ? AND created_at >= ? GROUP BY type",
          )
          .bind(this.tenantId, campaignId, sinceTs)
          .all<{ type: TikTokEventType; n: number }>()
      : await this.db
          .prepare("SELECT type, COUNT(*) AS n FROM tiktok_events WHERE tenant_id = ? AND created_at >= ? GROUP BY type")
          .bind(this.tenantId, sinceTs)
          .all<{ type: TikTokEventType; n: number }>();
    for (const r of rows.results ?? []) if (r.type in base) base[r.type] = Number(r.n);
    return base;
  }

  // ---- export / erase ----

  /** Everything TikTok this tenant owns, without any token or verifier. */
  async exportAll(): Promise<Record<string, unknown[]>> {
    const out: Record<string, unknown[]> = {};
    const account = await this.db
      .prepare(
        `SELECT tenant_id, tiktok_user_id, username, display_name, is_business_account, access_expires_at, refresh_expires_at,
                scope, status, paused_reason, token_refreshed_at, connected_at, updated_at
         FROM tiktok_accounts WHERE tenant_id = ?`,
      )
      .bind(this.tenantId)
      .all();
    out.tiktok_accounts = account.results ?? [];
    for (const t of ["tiktok_campaigns", "tiktok_comments", "tiktok_people", "tiktok_events"]) {
      const rows = await this.db.prepare(`SELECT * FROM ${t} WHERE tenant_id = ?`).bind(this.tenantId).all();
      out[t] = rows.results ?? [];
    }
    return out;
  }

  /** Erase every TikTok row of this tenant, and its tt: claims. The Instagram rows stay. */
  async eraseAll(): Promise<void> {
    const [lo, hi] = claimRange(TT_CLAIM_PREFIX);
    await this.db.batch([
      ...TIKTOK_TABLES.map((t) => this.db.prepare(`DELETE FROM ${t} WHERE tenant_id = ?`).bind(this.tenantId)),
      this.db.prepare("DELETE FROM send_claims WHERE tenant_id = ? AND key >= ? AND key < ?").bind(this.tenantId, lo, hi),
    ]);
  }
}

/** [lo, hi) covering every key that starts with `prefix`: an index range on (tenant_id, key). */
function claimRange(prefix: string): [string, string] {
  return [prefix, prefix + "￿"];
}

// ---- reads across tenants (module functions, like registry.ts) ----

/** The tenant that holds this TikTok account, if any (one tenant per TikTok account). */
export async function tenantHoldingTikTokAccount(db: D1Database, tiktokUserId: string): Promise<string | null> {
  const row = await db
    .prepare("SELECT tenant_id FROM tiktok_accounts WHERE tiktok_user_id = ?")
    .bind(tiktokUserId)
    .first<{ tenant_id: string }>();
  return row?.tenant_id ?? null;
}

/**
 * TikTok tenants the cron must restart that the Instagram pass does not already cover: a TikTok
 * account that is active (or paused for credit, so a top-up resumes it), on a tenant that is NOT
 * an Instagram polling tenant (mode polling, status active or paused_credit). A TikTok-only tenant
 * (Instagram never connected, status `connecting`) is one of these.
 */
const TIKTOK_TICK_WHERE = `a.status IN ('active','paused_credit')
  AND EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id = a.tenant_id)
  AND NOT EXISTS (SELECT 1 FROM tenants t WHERE t.tenant_id = a.tenant_id AND t.mode = 'polling' AND t.status IN ('active','paused_credit'))`;

export async function listTikTokTenantsForTick(db: D1Database, limit: number, offset = 0): Promise<Array<{ tenant_id: string }>> {
  const rows = await db
    .prepare(`SELECT a.tenant_id FROM tiktok_accounts a WHERE ${TIKTOK_TICK_WHERE} ORDER BY a.tenant_id LIMIT ? OFFSET ?`)
    .bind(limit, offset)
    .all<{ tenant_id: string }>();
  return rows.results ?? [];
}

export async function countTikTokTenantsForTick(db: D1Database): Promise<number> {
  const row = await db.prepare(`SELECT COUNT(*) AS n FROM tiktok_accounts a WHERE ${TIKTOK_TICK_WHERE}`).first<{ n: number }>();
  return Number(row?.n ?? 0);
}

/** Delete PKCE rows nobody used (the daily job). */
export async function purgeExpiredTikTokStates(db: D1Database, nowSeconds: number): Promise<number> {
  const res = await db.prepare("DELETE FROM tiktok_oauth_states WHERE expires_at <= ?").bind(nowSeconds).run();
  return Number(res.meta?.changes ?? 0);
}

// ---- secrets (the only functions that produce TikTok plaintext) ----

/**
 * The additional authenticated data of each TikTok secret: the tenant id plus what it is, so a
 * ciphertext cannot be moved to another tenant or to another column (crypto.ts, same envelope).
 */
export type TikTokSecretKind = "access" | "refresh" | "pkce";

function aad(tenantId: string, kind: TikTokSecretKind): string {
  return `${tenantId}|tiktok:${kind}`;
}

export async function sealTikTokSecret(env: HostedEnv, tenantId: string, kind: TikTokSecretKind, plaintext: string): Promise<string> {
  return await encryptSecret(env.TOKEN_KEK, aad(tenantId, kind), plaintext);
}

export async function openTikTokSecret(env: HostedEnv, tenantId: string, kind: TikTokSecretKind, blob: string): Promise<string> {
  const keks = [env.TOKEN_KEK, env.TOKEN_KEK_PREVIOUS ?? ""].filter(Boolean);
  return await decryptSecret(keks, aad(tenantId, kind), blob);
}

export interface TikTokTokens {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: number;
  refreshExpiresAt: number;
}

/** Both tokens of a row, in plaintext, or null when they cannot be opened. */
export async function openTikTokTokens(env: HostedEnv, row: TikTokAccountRow): Promise<TikTokTokens | null> {
  try {
    return {
      accessToken: await openTikTokSecret(env, row.tenant_id, "access", row.access_token_enc),
      refreshToken: await openTikTokSecret(env, row.tenant_id, "refresh", row.refresh_token_enc),
      accessExpiresAt: row.access_expires_at,
      refreshExpiresAt: row.refresh_expires_at,
    };
  } catch (e) {
    console.warn(`[chatmany] ${row.tenant_id}: TikTok tokens cannot be opened (${e instanceof Error ? e.message : String(e)})`);
    return null;
  }
}
