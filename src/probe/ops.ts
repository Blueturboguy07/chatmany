// The operator's emergency brake: a floor under every Instagram poll interval, set at runtime
// (POST /hosted/ops/poll-floor, admin token) with no deploy. 0 or absent = no floor. Stored in the
// shared kv table under the reserved tenant id "_ops"; read at most every 30 s per isolate.

const OPS_TENANT = "_ops";
const KEY = "poll_floor_seconds";
const CACHE_MS = 30_000;
let cached: { at: number; value: number } | null = null;

export async function pollFloorSeconds(db: D1Database): Promise<number> {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.value;
  let value = 0;
  try {
    const row = await db.prepare("SELECT value FROM kv WHERE tenant_id = ? AND key = ?").bind(OPS_TENANT, KEY).first<{ value: string }>();
    const n = Number(row?.value ?? 0);
    value = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  } catch {
    value = cached?.value ?? 0;
  }
  cached = { at: Date.now(), value };
  return value;
}

export async function setPollFloorSeconds(db: D1Database, seconds: number): Promise<number> {
  const v = Number.isFinite(seconds) && seconds > 0 ? Math.min(3600, Math.floor(seconds)) : 0;
  await db
    .prepare(
      `INSERT INTO kv (tenant_id, key, value, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (tenant_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
    )
    .bind(OPS_TENANT, KEY, String(v), Math.floor(Date.now() / 1000))
    .run();
  cached = { at: Date.now(), value: v };
  return v;
}

/** Test hook: forget the cached floor. */
export function resetPollFloorCache(): void {
  cached = null;
}
