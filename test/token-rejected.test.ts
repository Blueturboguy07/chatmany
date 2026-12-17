// Instagram can end a token long before its expiry date: the creator changes their password,
// removes the app, or Meta resets the session. Every read then answers code 190.
//
// 2026-12-14: that happened to a tenant with 36 automations. The Worker only looked at the expiry
// date, so the tenant stayed "active", the app showed no warning, and nothing was sent for three
// days. These tests hold the fix:
//
//   - a refused token marks the tenant paused_meta once, with the reason the status route reads;
//   - one refused read ends the run (no call per post, no message read);
//   - any other read failure changes nothing;
//   - a good read after a reconnect clears the mark, so a later refusal is reported again.

import { describe, expect, it } from "vitest";
import { InstagramApiError } from "../src/api/client";
import { TenantDb } from "../src/tenant/db";
import { UsageMeter } from "../src/tenant/metering";
import { K_TOKEN_REJECTED, TOKEN_REJECTED_REASON, TenantRunner } from "../src/tenant/runner";
import type { Campaign } from "../src/types";
import { FakeClient } from "./helpers/fakeClient";
import { makeTestDb } from "./helpers/fakeD1";
import { FakeStorage } from "./helpers/fakeStorage";

const REFUSED = () =>
  new InstagramApiError(
    "Error validating access token: The session has been invalidated because the user changed their password or Facebook has changed the session for security reasons.",
    400,
    190,
    460,
  );

function campaign(id: string, mediaId: string): Campaign {
  return {
    campaign_id: id,
    media_id: mediaId,
    keywords: ["link"],
    deliver_in_opening: true,
    reward: { type: "link", value: "https://example.com/guide" },
    copy: { opening: "Here you go", delivery: "Here is the link: {reward}" },
  } as Campaign;
}

async function harness() {
  const d1 = makeTestDb();
  const db = new TenantDb(d1, "t_tok");
  const storage = new FakeStorage();
  const client = new FakeClient();
  const meter = new UsageMeter({ tenantId: "t_tok", db, publikUserId: null, storage, endpoint: undefined, token: undefined });
  for (const m of ["media-1", "media-2", "media-3"]) {
    client.seedComments(m, [[{ id: `${m}-c0`, text: "link please", igsid: `${m}-u0` }]]);
    await db.upsertCampaign(campaign(`c-${m}`, m), true);
  }
  const statuses: Array<{ status: string; reason: string | null }> = [];
  const reads = { comments: 0, conversations: 0 };
  let failure: (() => Error) | null = null;
  const realComments = client.getCommentsPage.bind(client);
  client.getCommentsPage = async (mediaId: string, limit = 50, after?: string) => {
    reads.comments++;
    if (failure) throw failure();
    return realComments(mediaId, limit, after);
  };
  const realConversations = client.getConversations.bind(client);
  client.getConversations = async (limit = 20) => {
    reads.conversations++;
    if (failure) throw failure();
    return realConversations(limit);
  };
  const runner = new TenantRunner({
    tenantId: "t_tok",
    db,
    storage,
    client: client.asClient(),
    meter,
    igUserId: "owner",
    limits: { sendIntervalMs: 0 },
    onStatus: async (status, reason) => {
      statuses.push({ status, reason });
    },
  });
  return { runner, storage, statuses, reads, fail: (f: (() => Error) | null) => (failure = f) };
}

describe("Instagram refuses the token (code 190)", () => {
  it("marks the tenant paused_meta once, with the reason the status route reads", async () => {
    const h = await harness();
    h.fail(REFUSED);

    const first = await h.runner.runPoll();
    expect(first.tokenRejected).toBe(true);
    expect(first.sends).toBe(0);
    expect(h.statuses).toEqual([{ status: "paused_meta", reason: TOKEN_REJECTED_REASON }]);
    expect(await h.storage.get<number>(K_TOKEN_REJECTED)).toBeGreaterThan(0);

    const second = await h.runner.runPoll();
    expect(second.tokenRejected).toBe(true);
    expect(h.statuses).toHaveLength(1); // not written again on every poll
  });

  it("stops the run after the first refused read", async () => {
    const h = await harness();
    h.fail(REFUSED);
    await h.runner.runPoll();
    expect(h.reads.comments).toBe(1); // three posts, one call
    expect(h.reads.conversations).toBe(0);
  });

  it("is reported by the backlog sweep too", async () => {
    const h = await harness();
    h.fail(REFUSED);
    const report = await h.runner.runSweep();
    expect(report.tokenRejected).toBe(true);
    expect(h.statuses).toEqual([{ status: "paused_meta", reason: TOKEN_REJECTED_REASON }]);
  });

  it("changes nothing for any other read failure", async () => {
    const h = await harness();
    h.fail(() => new InstagramApiError("An unknown error has occurred.", 500, 1));
    const a = await h.runner.runPoll();
    h.fail(() => new InstagramApiError("(#4) Application request limit reached", 400, 4));
    const b = await h.runner.runPoll();
    h.fail(() => new Error("socket hang up"));
    const c = await h.runner.runPoll();
    expect([a.tokenRejected, b.tokenRejected, c.tokenRejected]).toEqual([undefined, undefined, undefined]);
    expect(h.statuses).toEqual([]);
    expect(await h.storage.get<number>(K_TOKEN_REJECTED)).toBeUndefined();
  });

  it("answers comments again after a reconnect, and reports a later refusal again", async () => {
    const h = await harness();
    h.fail(REFUSED);
    await h.runner.runPoll();
    expect(h.statuses).toHaveLength(1);

    h.fail(null); // the creator connected again: reads work
    const good = await h.runner.runPoll();
    expect(good.tokenRejected).toBeUndefined();
    expect(good.sends).toBeGreaterThan(0);
    expect(await h.storage.get<number>(K_TOKEN_REJECTED)).toBe(0);
    expect(h.statuses).toHaveLength(1); // the connect route sets "active", not the runner

    h.fail(REFUSED);
    await h.runner.runPoll();
    expect(h.statuses).toHaveLength(2);
    expect(h.statuses[1]).toEqual({ status: "paused_meta", reason: TOKEN_REJECTED_REASON });
  });
});
