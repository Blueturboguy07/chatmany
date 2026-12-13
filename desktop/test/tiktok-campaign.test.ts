import { describe, expect, it } from "vitest";
import {
  REPLY_TOO_LONG,
  TIKTOK_REPLIES_MAX,
  TIKTOK_REPLY_MAX,
  campaignFromDraft,
  newDraft,
  newTikTokDraft,
  tiktokCampaignFromDraft,
  tiktokDraftFromCampaign,
  tiktokDraftProblems,
  type TikTokDraft,
} from "../src/shared/campaign";
import type { TikTokCampaign, TikTokCampaignRow } from "../src/shared/tiktok";

const filled = (over: Partial<TikTokDraft> = {}): TikTokDraft => ({ ...newTikTokDraft(), media_id: "7716000000000000001", keywords: "Link, guide, link", replies: ["  Check my bio!  "], ...over });

describe("the TikTok automation", () => {
  it("is the contract's shape: platform tiktok, the video, keywords, one public reply, no DM fields", () => {
    const c = tiktokCampaignFromDraft(filled(), "ab12cd34");
    expect(c).toEqual({
      campaign_id: "tt-comment-link-ab12cd34",
      name: "Comment Link",
      platform: "tiktok",
      media_id: "7716000000000000001",
      keywords: ["Link", "guide"],
      exclude: [],
      public_reply: { enabled: true, texts: ["Check my bio!"] },
    });
    for (const key of ["reward", "copy", "deliver_in_opening", "check_follow", "ask_email"]) expect(c).not.toHaveProperty(key);
  });

  it("names a new one the way Instagram does, with a tt- prefix, and keeps the id of a saved one", () => {
    const ig = campaignFromDraft({ ...newDraft(), name: "Guide drop", media_id: "1", keywords: "x", link: "https://a.example" }, "ff00ff00");
    const tt = tiktokCampaignFromDraft(filled({ name: "Guide drop" }), "ff00ff00");
    expect(ig.campaign_id).toBe("guide-drop-ff00ff00");
    expect(tt.campaign_id).toBe(`tt-${ig.campaign_id}`);
    expect(tiktokCampaignFromDraft(filled({ campaign_id: "tt-old-1" }), "new").campaign_id).toBe("tt-old-1");
  });

  it("reads a saved automation back, and keeps what the form does not show (since)", () => {
    const saved: TikTokCampaignRow = {
      campaign_id: "tt-guide-1",
      name: "Guide",
      platform: "tiktok",
      media_id: "7716",
      keywords: ["guide", "pdf"],
      exclude: ["spam"],
      public_reply: { enabled: true, texts: ["One", "Two"] },
      since: 1_796_000_000,
      active: false,
      archived: false,
      updated_at: 5,
    };
    const draft = tiktokDraftFromCampaign(saved);
    expect(draft).toMatchObject({ campaign_id: "tt-guide-1", name: "Guide", media_id: "7716", keywords: "guide, pdf", exclude: "spam", replies: ["One", "Two"], active: false });
    const again = tiktokCampaignFromDraft(draft, "other");
    expect(again).toEqual({ campaign_id: "tt-guide-1", name: "Guide", platform: "tiktok", media_id: "7716", keywords: ["guide", "pdf"], exclude: ["spam"], public_reply: { enabled: true, texts: ["One", "Two"] }, since: 1_796_000_000 });
    expect(again).not.toHaveProperty("active");
    expect(again).not.toHaveProperty("updated_at");
  });

  it("starts a draft with one empty reply, and reads a saved one without texts the same way", () => {
    expect(newTikTokDraft().replies).toEqual([""]);
    const bare: TikTokCampaign = { campaign_id: "tt-x", platform: "tiktok", media_id: "1", keywords: ["a"], public_reply: { enabled: true, texts: [] } };
    expect(tiktokDraftFromCampaign(bare).replies).toEqual([""]);
    expect(tiktokDraftFromCampaign(bare).active).toBe(true);
  });

  it("says every problem next to its field, in the order of the form", () => {
    expect(tiktokDraftProblems(newTikTokDraft())).toEqual([
      { field: "media", message: "Pick the video this automation watches." },
      { field: "keywords", message: "Add at least one keyword." },
      { field: "reply-0", message: "Write the reply." },
    ]);
    expect(tiktokDraftProblems(filled())).toEqual([]);
  });

  it("allows 1 to 5 replies of at most 150 characters, counted without the spaces around them", () => {
    const exact = "x".repeat(TIKTOK_REPLY_MAX);
    expect(tiktokDraftProblems(filled({ replies: [`  ${exact}  `] }))).toEqual([]);
    expect(tiktokDraftProblems(filled({ replies: [`${exact}y`] }))).toEqual([{ field: "reply-0", message: REPLY_TOO_LONG }]);
    expect(tiktokDraftProblems(filled({ replies: ["ok", "  "] }))).toEqual([{ field: "reply-1", message: "Write this reply, or remove it." }]);
    const five = Array.from({ length: TIKTOK_REPLIES_MAX }, (_, i) => `Reply ${i}`);
    expect(tiktokDraftProblems(filled({ replies: five }))).toEqual([]);
    expect(tiktokDraftProblems(filled({ replies: [...five, "six"] }))).toEqual([{ field: "reply-5", message: "Remove this reply: 5 replies is the most." }]);
    expect(tiktokCampaignFromDraft(filled({ replies: [...five, "six"] }), "x").public_reply.texts).toHaveLength(TIKTOK_REPLIES_MAX);
  });
});
