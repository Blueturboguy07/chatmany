// Runs the probe (probe.ts) for the polling tenants, several rounds per cron minute, in plain
// Worker invocations. With a PROBE_QUEUE binding the cron splits the tenants into chunks and each
// chunk runs in its own queue invocation (its own CPU and subrequest limits), so the work spreads
// as tenants are added. Without the binding the cron runs them itself (fine for a few dozen).

import { InstagramClient } from "../api/client";
import { callTenant } from "../routes/hosted";
import { TenantDb } from "../tenant/db";
import { pollIntervalSeconds } from "../tenant/do";
import { getTenant, listTenantsForTick, tenantAccessToken } from "../tenant/registry";
import type { HostedEnv } from "../types";
import { pollFloorSeconds } from "./ops";
import { probeCovers, probeMode, probeTenant } from "./probe";

/** Tenants per queue message. Each round makes about 5 reads per tenant, so 4 rounds x 20 = 400 calls. */
export const PROBE_CHUNK = 20;
/** Tenants probed at once inside a round. */
export const PROBE_PARALLEL = 10;
/** The most tenants the cron hands out per minute (one indexed read). */
export const PROBE_MAX_TENANTS = 5000;

/** The tenant ids the probe covers this minute: polling, active, and inside PROBE_TENANTS. */
export async function probeTenantIds(env: HostedEnv): Promise<string[]> {
  const rows = await listTenantsForTick(env.DB, "polling", PROBE_MAX_TENANTS, 0);
  return rows.map((r) => r.tenant_id).filter((id) => probeCovers(env, id));
}

/** Called by the minute cron. Hands the work to the queue in chunks, or runs it inline. */
export async function startProbeMinute(env: HostedEnv & { PROBE_QUEUE?: Queue<{ tenants: string[] }> }): Promise<number> {
  if (probeMode(env) === "off") return 0;
  const ids = await probeTenantIds(env);
  if (ids.length === 0) return 0;
  if (env.PROBE_QUEUE) {
    const batch: Array<{ body: { tenants: string[] } }> = [];
    for (let i = 0; i < ids.length; i += PROBE_CHUNK) batch.push({ body: { tenants: ids.slice(i, i + PROBE_CHUNK) } });
    // sendBatch takes at most 100 messages at a time.
    for (let i = 0; i < batch.length; i += 100) await env.PROBE_QUEUE.sendBatch(batch.slice(i, i + 100));
    return ids.length;
  }
  await runProbeRounds(env, ids);
  return ids.length;
}

/**
 * The rounds of one minute for these tenants: one every poll interval (15 s gives 4), each
 * started on its own mark so a slow round does not push the next one late. Waiting between
 * rounds costs nothing: a Worker is billed for CPU time, not wall time.
 */
export async function runProbeRounds(
  env: HostedEnv,
  tenantIds: string[],
  opts: { rounds?: number; intervalMs?: number; sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const interval = opts.intervalMs ?? Math.max(pollIntervalSeconds(env), await pollFloorSeconds(env.DB)) * 1000;
  // Shadow mode reads Instagram on top of the objects' own polls, so it runs one round a minute:
  // enough to compare its answers with what the objects find, without doubling the reads.
  const rounds = opts.rounds ?? (probeMode(env) === "shadow" ? 1 : Math.max(1, Math.floor(60_000 / interval)));
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const start = Date.now();
  for (let r = 0; r < rounds; r++) {
    const wait = start + r * interval - Date.now();
    if (wait > 0) await sleep(wait);
    await probeRound(env, tenantIds);
  }
}

/** One round: probe each tenant, wake the ones with work (mode on) or log what it would do (shadow). */
export async function probeRound(env: HostedEnv, tenantIds: string[]): Promise<Array<{ tenantId: string; wake: boolean; reason: string }>> {
  const mode = probeMode(env);
  const out: Array<{ tenantId: string; wake: boolean; reason: string }> = [];
  for (let i = 0; i < tenantIds.length; i += PROBE_PARALLEL) {
    const chunk = tenantIds.slice(i, i + PROBE_PARALLEL);
    const done = await Promise.allSettled(chunk.map((id) => probeOne(env, id)));
    done.forEach((d, j) => {
      const tenantId = chunk[j]!;
      if (d.status === "rejected") {
        console.warn(`[chatmany] probe failed for ${tenantId}: ${d.reason instanceof Error ? d.reason.message : String(d.reason)}`);
        return;
      }
      out.push({ tenantId, ...d.value });
    });
  }
  const woke = out.filter((o) => o.wake);
  if (woke.length > 0) console.log(`[chatmany] probe ${mode}: ${woke.length} of ${out.length} with work (${woke.map((w) => `${w.tenantId}:${w.reason}`).join(", ")})`);
  return out;
}

async function probeOne(env: HostedEnv, tenantId: string): Promise<{ wake: boolean; reason: string }> {
  const tenant = await getTenant(env.DB, tenantId);
  if (!tenant || tenant.status !== "active" || tenant.mode !== "polling") return { wake: false, reason: "skip" };
  const token = await tenantAccessToken(env, tenant);
  if (!token) return { wake: false, reason: "no_token" };
  const client = new InstagramClient(token, env.GRAPH_VERSION, tenant.ig_user_id ?? "me");
  const result = await probeTenant({ db: new TenantDb(env.DB, tenantId), client, igUserId: tenant.ig_user_id });
  if (result.wake && probeMode(env) === "on") await callTenant(env, tenantId, "/poll", {});
  return { wake: result.wake, reason: result.reason };
}
