// Thin, typed wrappers over the official Instagram API with Instagram Login
// (host: graph.instagram.com). No scraping, no unofficial endpoints. All calls are
// documented Graph API operations. Build only from Meta docs; verify endpoint paths
// against the API version pinned in wrangler.toml (GRAPH_VERSION).

const GRAPH_HOST = "https://graph.instagram.com";

/** Meta error codes that indicate rate limiting / throttling (Section 10). */
const RATE_LIMIT_CODES = new Set([4, 17, 32, 613, 80007, 368]);

/**
 * Instagram's spam limit on the account ("We limit how often you can post, comment or do other
 * things in a given amount of time"). Seen 2026-11-16 on a private reply. It is not a refusal of
 * one message: the account must stop for a while. Retrying every poll makes the limit last longer.
 */
const SPAM_LIMIT_TEXT = /limit how often you can|temporarily blocked|action blocked/i;

export class InstagramApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: number,
    readonly subcode?: number,
    readonly fbtraceId?: string,
  ) {
    super(message);
    this.name = "InstagramApiError";
  }

  /** True when the platform is telling us to back off. */
  get isRateLimit(): boolean {
    return this.status === 429 || (this.code !== undefined && RATE_LIMIT_CODES.has(this.code)) || SPAM_LIMIT_TEXT.test(this.message);
  }

  /**
   * True when Instagram refuses the token itself (code 190): the creator changed their password,
   * removed the app, or Meta ended the session. Waiting does not help: the creator must connect
   * again. This can happen long before the token's expiry date.
   */
  get isTokenRejected(): boolean {
    return this.code === 190;
  }
}

// ---- message payload shapes ----

export interface Button {
  type: "postback" | "web_url";
  title: string;
  payload?: string;
  url?: string;
}

export interface QuickReply {
  content_type: "text" | "user_email";
  title?: string;
  payload?: string;
}

export interface IgComment {
  id: string;
  text: string;
  timestamp?: string;
  username?: string;
  from?: { id: string; username?: string };
  /** True while the comment is hidden. Read only by listCommentThreads. */
  hidden?: boolean;
}

/** A comment with the replies under it, as the creator's comment list shows them. */
export interface IgCommentThread extends IgComment {
  replies: IgComment[];
}

export interface IgMedia {
  id: string;
  caption?: string;
  media_type?: string;
  media_url?: string;
  thumbnail_url?: string;
  permalink?: string;
  like_count?: number;
  comments_count?: number;
}

export interface IgProfile {
  user_id: string;
  username: string;
  account_type?: string;
  profile_picture_url?: string;
  followers_count?: number;
}

export interface IgMessage {
  id?: string;
  from?: { id: string; username?: string };
  to?: { data?: Array<{ id: string }> };
  message?: string;
  created_time?: string;
}

export interface IgConversation {
  id: string;
  messages?: { data?: IgMessage[] };
}

export class InstagramClient {
  constructor(
    private readonly accessToken: string,
    private readonly version: string,
    /** The connected account's IG user id; message sends are POSTed to /{igUserId}/messages. */
    private readonly igUserId: string = "me",
  ) {}

  /** Instagram's rate-limit header from the last answer, when it sent one. */
  lastUsage: string | null = null;

  private base(path: string): string {
    return `${GRAPH_HOST}/${this.version}${path.startsWith("/") ? path : `/${path}`}`;
  }

  /** GET with query params; access_token appended automatically. */
  private async get<T>(path: string, params: Record<string, string> = {}): Promise<T> {
    const url = new URL(this.base(path));
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
    url.searchParams.set("access_token", this.accessToken);
    const res = await fetch(url.toString(), { method: "GET" });
    return this.parse<T>(res);
  }

  /** POST JSON body; access_token as a query param (Graph convention). */
  private async post<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const url = new URL(this.base(path));
    url.searchParams.set("access_token", this.accessToken);
    const res = await fetch(url.toString(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return this.parse<T>(res);
  }

  /** DELETE; access_token as a query param (Graph convention). */
  private async del<T>(path: string): Promise<T> {
    const url = new URL(this.base(path));
    url.searchParams.set("access_token", this.accessToken);
    return this.parse<T>(await fetch(url.toString(), { method: "DELETE" }));
  }

  private async parse<T>(res: Response): Promise<T> {
    const usage = res.headers?.get?.("x-business-use-case-usage") ?? res.headers?.get?.("x-app-usage") ?? null;
    if (usage) this.lastUsage = usage;
    const text = await res.text();
    let json: unknown = undefined;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      // non-JSON error body
    }
    if (!res.ok) {
      const err = (json as { error?: { message?: string; code?: number; error_subcode?: number; fbtrace_id?: string } })
        ?.error;
      throw new InstagramApiError(
        err?.message ?? `HTTP ${res.status}`,
        res.status,
        err?.code,
        err?.error_subcode,
        err?.fbtrace_id,
      );
    }
    return json as T;
  }

  // ---- messaging (Send API) ----

  /** Send a plain text DM to a user by IGSID. */
  sendText(recipientIgsid: string, text: string): Promise<{ recipient_id?: string; message_id?: string }> {
    return this.post(`/${this.igUserId}/messages`, {
      recipient: { id: recipientIgsid },
      message: { text },
    });
  }

  /** Send a text DM with quick-reply chips (rendered after the thread is accepted). */
  sendQuickReplies(
    recipientIgsid: string,
    text: string,
    quickReplies: QuickReply[],
  ): Promise<{ message_id?: string }> {
    return this.post(`/${this.igUserId}/messages`, {
      recipient: { id: recipientIgsid },
      message: { text, quick_replies: quickReplies },
    });
  }

  /** Send a button-template message with postback buttons (survives the Requests folder). */
  sendButtonTemplate(
    recipient: { igsid?: string; commentId?: string },
    text: string,
    buttons: Button[],
  ): Promise<{ message_id?: string }> {
    return this.post(`/${this.igUserId}/messages`, {
      recipient: recipient.commentId ? { comment_id: recipient.commentId } : { id: recipient.igsid },
      message: {
        attachment: {
          type: "template",
          payload: { template_type: "button", text, buttons },
        },
      },
    });
  }

  /**
   * Open a chat with a fresh commenter via a private reply to their comment. This is the only
   * sanctioned way to DM a new commenter — valid up to 7 days after the comment, once per comment.
   * The opening message uses a button template so it survives the Requests folder (Section: Step 1).
   */
  privateReplyWithButtons(
    commentId: string,
    text: string,
    buttons: Button[],
  ): Promise<{ message_id?: string }> {
    return this.sendButtonTemplate({ commentId }, text, buttons);
  }

  /**
   * Open a chat with a fresh commenter by private-replying with the delivery text itself — no
   * button, no tap (`deliver_in_opening`). Byte-identical in shape to what ManyChat sends.
   */
  privateReplyText(commentId: string, text: string): Promise<{ message_id?: string }> {
    return this.post(`/${this.igUserId}/messages`, {
      recipient: { comment_id: commentId },
      message: { text },
    });
  }

  // ---- public comment actions ----

  /** Post a public reply under a comment (text only; publishes asynchronously). */
  replyToComment(commentId: string, message: string): Promise<{ id?: string }> {
    return this.post(`/${commentId}/replies`, { message });
  }

  /**
   * Hide or show a comment. This is Instagram's only update operation on a comment: the API
   * cannot change its text. Comments by the media's owner always stay visible.
   */
  setCommentHidden(commentId: string, hide: boolean): Promise<{ success?: boolean }> {
    return this.post(`/${commentId}`, { hide });
  }

  /** Delete a comment on the account's own media. */
  deleteComment(commentId: string): Promise<{ success?: boolean }> {
    return this.del(`/${commentId}`);
  }

  // NOTE: there is deliberately no likeComment() here. Instagram's API cannot like a comment.
  // Its comment operations are limited to: read (GET /{media-id}/comments), reply
  // (POST /{comment-id}/replies), delete (DELETE /{comment-id}), hide/unhide
  // (POST /{comment-id}), and enable/disable on media (POST /{media-id}). There is no /likes
  // edge. An earlier version posted to /{comment-id}/likes, which simply errored on every
  // triggering comment.

  // ---- reads ----

  /** Read comments on a media object. Only called for media attached to an active campaign. */
  async getComments(mediaId: string, limit = 50): Promise<IgComment[]> {
    const res = await this.get<{ data?: IgComment[] }>(`/${mediaId}/comments`, {
      fields: "id,text,timestamp,username,from{id,username}",
      limit: String(limit),
    });
    return res.data ?? [];
  }

  /**
   * One page of a media's comments, newest first, including inline replies.
   *
   * The unpaged 100-comment read window is why the ghost reel lost ~1,850 comments outright: a
   * refused send released its claim to retry, but by the next tick the comment had scrolled out
   * of the newest-100 window and was never seen again. The hosted backlog sweep walks these
   * pages with a stored cursor (src/tenant/runner.ts).
   */
  async getCommentsPage(
    mediaId: string,
    limit = 50,
    after?: string,
  ): Promise<{ comments: IgComment[]; next?: string }> {
    const params: Record<string, string> = {
      fields:
        "id,text,timestamp,username,from{id,username},replies{id,text,timestamp,username,from{id,username}}",
      limit: String(limit),
    };
    if (after) params.after = after;
    const res = await this.get<{
      data?: Array<IgComment & { replies?: { data?: IgComment[] } }>;
      paging?: { cursors?: { after?: string }; next?: string };
    }>(`/${mediaId}/comments`, params);
    const comments: IgComment[] = [];
    for (const c of res.data ?? []) {
      comments.push(c);
      for (const r of c.replies?.data ?? []) comments.push(r);
    }
    // Only advance when Meta actually offers a next page; a cursor with no `next` is the end.
    const next = res.paging?.next ? res.paging?.cursors?.after : undefined;
    return { comments, next };
  }

  /** The newest comments on one post with their replies, for the creator's own comment list. */
  async listCommentThreads(mediaId: string, limit = 50): Promise<IgCommentThread[]> {
    const fields = "id,text,timestamp,username,hidden,from{id,username}";
    const res = await this.get<{ data?: Array<IgComment & { replies?: { data?: IgComment[] } }> }>(`/${mediaId}/comments`, {
      fields: `${fields},replies{${fields}}`,
      limit: String(limit),
    });
    // Instagram can list a reply twice: by itself, with its author, and under its comment, without one.
    // Keep it under the comment only, with the author from the entry of its own.
    const all = res.data ?? [];
    const byId = new Map(all.map((c) => [c.id, c]));
    const nested = new Set(all.flatMap((c) => (c.replies?.data ?? []).map((r) => r.id)));
    return all
      .filter((c) => !nested.has(c.id))
      .map((c) => ({
        ...c,
        replies: (c.replies?.data ?? []).map((r) => {
          const own = byId.get(r.id);
          return { ...r, username: r.username ?? own?.username, from: r.from ?? own?.from };
        }),
      }));
  }

  /** Read recent conversations + their messages (how inbound taps/replies arrive without webhooks). */
  async getConversations(limit = 20): Promise<IgConversation[]> {
    const res = await this.get<{ data?: IgConversation[] }>(`/${this.igUserId}/conversations`, {
      platform: "instagram",
      fields: "id,messages.limit(10){id,from,to,message,created_time}",
      limit: String(limit),
    });
    return res.data ?? [];
  }

  /**
   * The connected account's profile. Requests only widely-supported fields so OAuth connect never
   * fails on an account where an optional field (e.g. followers_count) isn't returnable; the
   * follower count is fetched separately, on demand, by getFollowersCount.
   */
  getMe(): Promise<IgProfile> {
    return this.get<IgProfile>(`/me`, {
      fields: "user_id,username,account_type,profile_picture_url",
    });
  }

  /** The connected account's media (for the builder media picker + preview). */
  async getMedia(limit = 25): Promise<IgMedia[]> {
    // The Graph API gives at most 100 posts for one call, so a longer list takes more calls.
    const out: IgMedia[] = [];
    let after: string | undefined;
    while (out.length < limit) {
      const params: Record<string, string> = {
        fields: "id,caption,media_type,media_url,thumbnail_url,permalink,like_count,comments_count",
        limit: String(Math.min(100, limit - out.length)),
      };
      if (after) params.after = after;
      const res = await this.get<{ data?: IgMedia[]; paging?: { cursors?: { after?: string }; next?: string } }>(`/me/media`, params);
      out.push(...(res.data ?? []));
      after = res.paging?.next ? res.paging?.cursors?.after : undefined;
      if (!after || (res.data ?? []).length === 0) break;
    }
    return out;
  }

  /**
   * Weak follower-count heuristic for verify_follow_count mode (Section: Step 3). The API cannot
   * verify a specific user's follow; this only reads the account's own follower total.
   */
  async getFollowersCount(): Promise<number | undefined> {
    const me = await this.get<IgProfile>(`/me`, { fields: "followers_count" });
    return me.followers_count;
  }
}

// ---- token endpoints (no access token instance needed) ----

/** Refresh a long-lived token (Section 9). Token must be >24h old and unexpired. Unversioned
 * endpoint, like the exchange (verified live Aug 2026). */
export async function refreshLongLivedToken(
  version: string,
  accessToken: string,
): Promise<{ access_token: string; expires_in: number }> {
  const url = new URL(`${GRAPH_HOST}/refresh_access_token`);
  url.searchParams.set("grant_type", "ig_refresh_token");
  url.searchParams.set("access_token", accessToken);
  const res = await fetch(url.toString());
  const text = await res.text();
  if (!res.ok) throw new InstagramApiError(`token refresh failed: ${text}`, res.status);
  return JSON.parse(text) as { access_token: string; expires_in: number };
}
