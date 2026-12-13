// A fake TikTokClient (src/api/tiktokMcp.ts) for the runner tests. Comments are kept newest first,
// as TikTok's list answers them, and paged by an index cursor. Each failure switch fires once per
// count, like the Instagram FakeClient.

import { TikTokCallError } from "../../src/api/tiktokMcp";
import type { TikTokClient, TikTokComment, TikTokCursor, TikTokPage, TikTokProfile, TikTokVideo } from "../../src/api/tiktokMcp";

type ReplyFailure = "refused" | "refused_permanent" | "rate_limit" | "auth" | "unknown_before" | "unknown_after";
type ReadFailure = "refused" | "rate_limit" | "auth" | "unknown";

export function ttComment(
  id: string,
  over: Partial<TikTokComment> & { at?: number } = {},
): TikTokComment {
  const { at, ...rest } = over;
  return {
    id,
    videoId: "v1",
    text: "link please",
    createTime: at ?? Math.floor(Date.now() / 1000),
    commenterId: `user-${id}`,
    username: `name_${id}`,
    isOwner: false,
    isReply: false,
    isHidden: false,
    ...rest,
  };
}

export class FakeTikTokClient implements TikTokClient {
  profile: TikTokProfile = { accountKey: "creator", username: "creator", displayName: "Creator", avatarUrl: "https://cdn.test/a.jpg", isBusinessAccount: false };
  videos: TikTokVideo[] = [];
  /** Video id -> comments, newest first. */
  comments: Record<string, TikTokComment[]> = {};
  replies: Array<{ videoId: string; commentId: string; text: string }> = [];
  reads: Array<{ videoId: string; cursor: TikTokCursor | null | undefined }> = [];
  replyFailures: ReplyFailure[] = [];
  readFailures: ReadFailure[] = [];

  /** Add comments to a video; newest first is kept whatever order they are given in. */
  seed(videoId: string, items: TikTokComment[]): void {
    const all = [...(this.comments[videoId] ?? []), ...items.map((c) => ({ ...c, videoId }))];
    this.comments[videoId] = all.sort((a, b) => b.createTime - a.createTime);
  }

  async getProfile(): Promise<TikTokProfile> {
    return this.profile;
  }

  async listVideos(cursor?: TikTokCursor | null, maxCount = 20): Promise<TikTokPage<TikTokVideo>> {
    const start = cursor ? Number(cursor) : 0;
    const items = this.videos.slice(start, start + maxCount);
    const next = start + maxCount;
    return { items, hasMore: next < this.videos.length, cursor: next < this.videos.length ? next : null };
  }

  async listComments(videoId: string, cursor?: TikTokCursor | null, maxCount = 30): Promise<TikTokPage<TikTokComment>> {
    this.reads.push({ videoId, cursor });
    const f = this.readFailures.shift();
    if (f) throw failure(f);
    const all = this.comments[videoId] ?? [];
    const start = cursor ? Number(cursor) : 0;
    const items = all.slice(start, start + maxCount);
    const next = start + maxCount;
    return { items, hasMore: next < all.length, cursor: next < all.length ? next : null };
  }

  async replyToComment(videoId: string, commentId: string, text: string): Promise<{ replyId: string | null }> {
    const f = this.replyFailures.shift();
    if (f && f !== "unknown_after") throw failure(f);
    this.replies.push({ videoId, commentId, text });
    if (f === "unknown_after") throw new TikTokCallError("TikTok did not answer (TimeoutError)", "unknown");
    return { replyId: `r-${commentId}` };
  }
}

function failure(f: ReplyFailure | ReadFailure): TikTokCallError {
  switch (f) {
    case "refused":
      return new TikTokCallError("TikTok code 40001: refused", "refused", { code: 40001 });
    case "refused_permanent":
      return new TikTokCallError("TikTok code 40007: comment not found", "refused", { code: 40007, permanent: true });
    case "rate_limit":
      return new TikTokCallError("TikTok code 40100: too many requests", "rate_limit", { code: 40100 });
    case "auth":
      return new TikTokCallError("TikTok refused the token (HTTP 401)", "auth", { status: 401 });
    default:
      return new TikTokCallError("TikTok did not answer", "unknown");
  }
}
