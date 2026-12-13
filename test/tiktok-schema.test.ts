// Migration 0008 and the TikTok data layer: additive only, tenant-scoped like 0005, covered by the
// 90-day retention job, and no TikTok module reaches the self-host accessor.

import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { describe, expect, it } from "vitest";
import { validateTikTokCampaign } from "../src/config";
import { RETENTION_SECONDS, purgeExpired, storageReport } from "../src/tenant/retention";
import { TikTokDb } from "../src/tenant/tiktokDb";
import { makeTestDb } from "./helpers/fakeD1";

const nodeRequire = createRequire(import.meta.url);
const { DatabaseSync } = nodeRequire("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };

function migrations(): Array<[string, string]> {
  const dir = new URL("../schema/", import.meta.url);
  return readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => [f, readFileSync(new URL(f, dir), "utf8")] as [string, string]);
}

const TIKTOK_TABLES = ["tiktok_accounts", "tiktok_oauth_states", "tiktok_campaigns", "tiktok_comments", "tiktok_people", "tiktok_events"];

describe("migration 0008", () => {
  it("is the last migration and only adds TikTok tables and indexes", () => {
    const files = migrations();
    const [name, sql] = files[files.length - 1]!;
    expect(name).toBe("0008_tiktok.sql");
    const statements = sql
      .replace(/--.*$/gm, "")
      .split(";")
      .map((s) => s.trim())
      .filter(Boolean);
    for (const st of statements) {
      expect(st, st).toMatch(/^CREATE (TABLE|INDEX) IF NOT EXISTS (idx_)?tiktok_/);
      expect(st).not.toMatch(/\b(ALTER|DROP|INSERT|UPDATE|DELETE)\b/i);
    }
  });

  it("leaves every existing table and row as it was on a populated database", () => {
    const db = new DatabaseSync(":memory:");
    const files = migrations();
    for (const [, sql] of files.slice(0, -1)) db.exec(sql);
    db.exec(`
      INSERT INTO tenants (tenant_id, publik_user_id, status, created_at, updated_at) VALUES ('t_1', 'u1', 'active', 1, 1);
      INSERT INTO campaigns (tenant_id, campaign_id, platform, media_id, config_json, active, updated_at) VALUES ('t_1', 'c1', 'instagram', 'm1', '{}', 1, 1);
      INSERT INTO conversations (tenant_id, igsid, campaign_id, state, updated_at, created_at) VALUES ('t_1', 'u', 'c1', 'DONE', 1, 1);
      INSERT INTO events (tenant_id, campaign_id, igsid, type, created_at) VALUES ('t_1', 'c1', 'u', 'delivered', 1);
      INSERT INTO send_claims (tenant_id, key, created_at) VALUES ('t_1', 'opening:c1:x', 1);
    `);
    const schemaOf = () =>
      (db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE '%tiktok%' ORDER BY name").all() as Array<Record<string, unknown>>).map((r) => JSON.stringify(r));
    const countsOf = () =>
      ["tenants", "campaigns", "conversations", "events", "send_claims"].map((t) => (db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get() as { n: number }).n);
    const before = schemaOf();
    const rowsBefore = countsOf();
    db.exec(files[files.length - 1]![1]);
    expect(schemaOf()).toEqual(before);
    expect(countsOf()).toEqual(rowsBefore);
    // Applying it twice is harmless.
    db.exec(files[files.length - 1]![1]);
  });

  it("puts tenant_id in every TikTok table and first in every TikTok index", () => {
    const db = new DatabaseSync(":memory:");
    for (const [, sql] of migrations()) db.exec(sql);
    for (const t of TIKTOK_TABLES) {
      const cols = (db.prepare(`PRAGMA table_info(${t})`).all() as Array<{ name: string; pk: number }>).map((c) => c.name);
      expect(cols, t).toContain("tenant_id");
    }
    const indexes = db
      .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_tiktok_%'")
      .all() as Array<{ name: string; sql: string }>;
    const global = new Set([
      "idx_tiktok_accounts_status", // the cron: status first, then tenant
      "idx_tiktok_oauth_states_expires", // the daily purge
      "idx_tiktok_comments_created",
      "idx_tiktok_people_updated",
      "idx_tiktok_events_created",
    ]);
    for (const ix of indexes) {
      if (global.has(ix.name)) continue;
      expect(ix.sql.replace(/\s+/g, " "), ix.name).toMatch(/\(\s*tenant_id/);
    }
  });
});

describe("TikTokDb", () => {
  it("names tenant_id in every statement of the class", () => {
    const src = readFileSync(new URL("../src/tenant/tiktokDb.ts", import.meta.url), "utf8");
    const body = src.slice(src.indexOf("export class TikTokDb"), src.indexOf("// ---- reads across tenants"));
    const statements = [...body.matchAll(/\.prepare\(\s*(`[^`]*`|"[^"]*")/g)].map((m) => m[1]!);
    expect(statements.length).toBeGreaterThan(25);
    for (const sql of statements) expect(sql, sql).toContain("tenant_id");
  });

  it("never touches another tenant's rows, and erases only its own", async () => {
    const d1 = makeTestDb();
    const a = new TikTokDb(d1, "t_a");
    const b = new TikTokDb(d1, "t_b");
    for (const db of [a, b]) {
      await db.upsertCampaign({ campaign_id: "same", platform: "tiktok", media_id: "v", keywords: ["k"], exclude: [], public_reply: { enabled: true, texts: ["t"] }, since: 1 });
      await db.recordReply({ campaignId: "same", commenterId: "p", username: "n", commentId: "c", replyId: null });
      await db.markCommentsProcessed([{ commentId: "c", videoId: "v", commenterId: "p", campaignId: "same", outcome: "replied" }]);
      await db.logEvents([{ campaignId: "same", type: "reply_posted", commenterId: "p" }]);
      await db.putOAuthState("h", "enc", "https://x");
    }
    expect(await a.claimReply("tt:reply:same:p")).toBe(true);
    expect(await b.claimReply("tt:reply:same:p")).toBe(true);
    expect(await a.takeOAuthState("h")).not.toBeNull();
    expect(await a.takeOAuthState("h")).toBeNull(); // single use
    await a.setCampaignActive("same", false);
    expect(await b.getActiveCampaigns()).toHaveLength(1);
    await a.eraseAll();
    expect(await a.listPeople(null)).toEqual([]);
    expect(await b.listPeople(null)).toHaveLength(1);
    expect((await b.processedCommentIds(["c"])).has("c")).toBe(true);
    expect(await b.takeOAuthState("h")).not.toBeNull();
    expect(await b.claimReply("tt:reply:same:p")).toBe(false);
  });

  it("refuses a claim key that is not a TikTok one", async () => {
    const db = new TikTokDb(makeTestDb(), "t_a");
    await expect(db.claimReply("opening:c1:x")).rejects.toThrow(/tt:/);
  });
});

describe("retention covers the TikTok rows", () => {
  it("deletes TikTok rows older than 90 days and unused sign-ins, and keeps the rest", async () => {
    const d1 = makeTestDb();
    const now = Math.floor(Date.now() / 1000);
    const old = now - RETENTION_SECONDS - 60;
    const fresh = now - 3600;
    for (const [tag, at] of [["old", old], ["new", fresh]] as const) {
      await d1.prepare("INSERT INTO tiktok_events (tenant_id, campaign_id, commenter_id, type, created_at) VALUES ('t_a', 'k', ?, 'reply_posted', ?)").bind(tag, at).run();
      await d1.prepare("INSERT INTO tiktok_comments (tenant_id, comment_id, video_id, commenter_id, campaign_id, outcome, created_at) VALUES ('t_a', ?, 'v', ?, 'k', 'replied', ?)").bind(tag, tag, at).run();
      await d1.prepare("INSERT INTO tiktok_people (tenant_id, campaign_id, commenter_id, username, comment_id, created_at, updated_at) VALUES ('t_a', 'k', ?, ?, ?, ?, ?)").bind(tag, tag, tag, at, at).run();
    }
    await d1.prepare("INSERT INTO tiktok_oauth_states (tenant_id, state_hash, verifier_enc, redirect_uri, created_at, expires_at) VALUES ('t_a', 'gone', 'e', 'https://x', ?, ?)").bind(now - 1000, now - 100).run();
    await d1.prepare("INSERT INTO tiktok_oauth_states (tenant_id, state_hash, verifier_enc, redirect_uri, created_at, expires_at) VALUES ('t_a', 'live', 'e', 'https://x', ?, ?)").bind(now, now + 900).run();
    await new TikTokDb(d1, "t_a").upsertCampaign({ campaign_id: "k", platform: "tiktok", media_id: "v", keywords: ["k"], exclude: [], public_reply: { enabled: true, texts: ["t"] } });
    await d1.prepare("UPDATE tiktok_campaigns SET updated_at = ?, created_at = ?").bind(old, old).run();

    const deleted = await purgeExpired(d1, now);
    expect(deleted).toMatchObject({ tiktok_events: 1, tiktok_comments: 1, tiktok_people: 1, tiktok_oauth_states: 1 });
    for (const t of ["tiktok_events", "tiktok_comments", "tiktok_people", "tiktok_oauth_states", "tiktok_campaigns"]) {
      const n = await d1.prepare(`SELECT COUNT(*) AS n FROM ${t}`).first<{ n: number }>();
      expect(n!.n, t).toBe(1);
    }
    const report = await storageReport(d1);
    expect(report.rows).toMatchObject({ tiktok_events: 1, tiktok_comments: 1, tiktok_people: 1 });
  });
});

describe("validateTikTokCampaign", () => {
  const ok = { campaign_id: "k", platform: "tiktok", media_id: "v", keywords: ["link"], public_reply: { enabled: true, texts: [" Sent! "] } };

  it("keeps only the TikTok fields and trims the texts", () => {
    expect(validateTikTokCampaign({ ...ok, reward: { type: "link", value: "x" }, copy: { opening: "o" }, since: 12.7, name: "N" })).toEqual({
      campaign_id: "k",
      name: "N",
      platform: "tiktok",
      media_id: "v",
      keywords: ["link"],
      exclude: [],
      public_reply: { enabled: true, texts: ["Sent!"] },
      since: 12,
    });
  });

  it("refuses what TikTok or the contract does not allow", () => {
    for (const bad of [
      { ...ok, platform: undefined },
      { ...ok, public_reply: { enabled: true, texts: ["a", "b", "c", "d", "e", "f"] } },
      { ...ok, public_reply: { enabled: true, texts: ["x".repeat(151)] } },
      { ...ok, public_reply: { enabled: true, texts: ["  "] } },
      { ...ok, exclude: [""] },
      { ...ok, keywords: "link" },
      { ...ok, name: 5 },
    ]) {
      expect(() => validateTikTokCampaign(bad), JSON.stringify(bad)).toThrow();
    }
    expect(() => validateTikTokCampaign({ ...ok, public_reply: { enabled: true, texts: ["😀".repeat(150)] } })).not.toThrow();
  });
});

describe("TikTok code never touches the self-host accessor", () => {
  for (const file of ["src/tenant/tiktokDb.ts", "src/tenant/tiktokRunner.ts", "src/routes/hostedTikTok.ts", "src/api/tiktokMcp.ts", "src/auth/tiktokOauth.ts"]) {
    it(`${file} imports no function from src/db`, () => {
      const url = new URL(`../${file}`, import.meta.url);
      const src = readFileSync(url, "utf8");
      const imports = [...src.matchAll(/^import[\s\S]*?from\s+"([^"]+)";/gm)].map((m) => m[1]!);
      const offending = imports
        .filter((p) => p.startsWith("."))
        .map((p) => new URL(p, url).pathname)
        .filter((p) => p.endsWith("/src/db"));
      expect(offending).toEqual([]);
    });
  }
});
