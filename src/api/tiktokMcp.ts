// TikTok Social MCP client (TikTok API for Business, "Organic Social MCP").
//
// THIS IS THE ONE FILE THAT KNOWS TIKTOK'S TOOLS. The tool names, the arguments each one gets, and
// the reading of every answer live here and nowhere else, so a correction from the live
// `tools/list` schemas is an edit to this file (and its test) only. Everything else in the Worker
// sees the small `TikTokClient` interface and the normalized shapes below.
//
// Transport: JSON-RPC 2.0 over HTTP POST to the MCP base URL, `Authorization: Bearer <access
// token>` (a token from src/auth/tiktokOauth.ts). The server may answer with plain JSON or with
// a text/event-stream body; both are read. If the server asks for an MCP session, the client
// runs `initialize` once and retries.
//
// Tool schemas and answers: verified live on 2026-12-12 with a real account (tools/list and one
// call of each read tool). No tool takes `business_id`: the server takes the account from the
// token. Every answer is HTTP 200 with `result.content[0].text` = the Business API envelope
// `{code, message, request_id, data}` as a JSON string; a failure is ALSO HTTP 200, with a non-zero
// `code` (e.g. 40130, a scope the user did not grant). A missing or bad token is HTTP 401 with the
// body `unauthorized`. The reply tool's answer was not seen live yet: any `code: 0` is success.
//
// Failure kinds (TikTokCallError.kind), which the runner acts on:
//   auth        the token was refused (HTTP 401, TikTok 40104/40105): refresh, never retry the send
//   rate_limit  HTTP 429 or TikTok 40100: stop and cool down
//   refused     the request was refused and nothing happened (other 4xx, a tool error, a non-zero
//               TikTok code): safe to retry later; `permanent` when it is about this one comment
//   unknown     no clear answer (network, timeout, 5xx, unreadable body): a reply MAY have been
//               posted, so it is never sent again

import { globalFetch } from "../tenant/metering";

export const TIKTOK_MCP_BASE = "https://business-api.tiktok.com/open_mcp/tt-ads-mcp-organic-social";

/** The four tools chatmany calls. */
export const TIKTOK_TOOLS = {
  profile: "account_user_get",
  videos: "account_user_post_list_get",
  comments: "account_user_comment_list_get",
  reply: "account_user_comment_reply_create",
} as const;

/** Business API v1.3 page limits (videos: max_count <= 20, comments: max_count <= 30). */
export const VIDEO_PAGE_MAX = 20;
export const COMMENT_PAGE_MAX = 30;
/** TikTok's limit for one comment reply, in characters. */
export const COMMENT_REPLY_MAX = 150;

/** The MCP protocol version sent by `initialize` (only used when the server asks for a session). */
const MCP_PROTOCOL_VERSION = "2025-06-18";
const CALL_TIMEOUT_MS = 15_000;

// ---------------------------------------------------------------- normalized shapes

export interface TikTokProfile {
  /**
   * What makes this account "the same account" for one-tenant-per-account: the lower-cased
   * username. The live answer carries no open_id or other account id (verified 2026-12-12).
   */
  accountKey: string | null;
  username: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  isBusinessAccount: boolean | null;
}

export interface TikTokVideo {
  id: string;
  caption: string;
  thumbnailUrl: string | null;
  permalink: string | null;
  /** Unix seconds, 0 when the answer had none. */
  createTime: number;
  likeCount?: number;
  commentCount?: number;
}

export interface TikTokComment {
  id: string;
  videoId: string;
  text: string;
  /** Unix seconds, 0 when the answer had none (such a comment is never answered). */
  createTime: number;
  /** TikTok's id for the person (`user_id`, 64 hex characters), or null. */
  commenterId: string | null;
  username: string | null;
  /** Written by the account that owns the video. */
  isOwner: boolean;
  /** A reply under another comment, not a top-level comment. */
  isReply: boolean;
  /** Hidden by the creator. */
  isHidden: boolean;
}

export type TikTokCursor = string | number;

export interface TikTokPage<T> {
  items: T[];
  hasMore: boolean;
  cursor: TikTokCursor | null;
}

/** What the runner and the routes use. Tests use test/helpers/fakeTikTokClient.ts. */
export interface TikTokClient {
  getProfile(): Promise<TikTokProfile>;
  /** The account's videos, newest first. */
  listVideos(cursor?: TikTokCursor | null, maxCount?: number): Promise<TikTokPage<TikTokVideo>>;
  /** Top-level comments of one video, newest first. */
  listComments(videoId: string, cursor?: TikTokCursor | null, maxCount?: number): Promise<TikTokPage<TikTokComment>>;
  /** Post one public reply under a comment. */
  replyToComment(videoId: string, commentId: string, text: string): Promise<{ replyId: string | null }>;
}

export type TikTokFailureKind = "auth" | "rate_limit" | "refused" | "unknown";

export class TikTokCallError extends Error {
  constructor(
    message: string,
    readonly kind: TikTokFailureKind,
    readonly detail: {
      status?: number;
      code?: number;
      /** A refusal about this one comment or video (gone, bad id): retrying it cannot help. */
      permanent?: boolean;
      /** TikTok refuses this kind of account (for the connect error tiktok_account_not_supported). */
      notSupported?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "TikTokCallError";
  }
}

// ---------------------------------------------------------------- tool arguments

/** Arguments for each tool (live schemas, 2026-12-12). One function per tool. */
export const toolArgs = {
  profile(): Record<string, unknown> {
    // Only these four work with our six scopes (followers_count gives code 40130).
    return { fields: ["username", "display_name", "profile_image", "is_business_account"] };
  },
  videos(cursor: TikTokCursor | null | undefined, maxCount: number): Record<string, unknown> {
    // `cursor` is unix milliseconds (an integer): the videos posted before it.
    const c = intCursor(cursor);
    return {
      max_count: clampInt(maxCount, 1, VIDEO_PAGE_MAX),
      fields: ["item_id", "caption", "thumbnail_url", "share_url", "create_time", "likes", "comments"],
      ...(c !== null ? { cursor: c } : {}),
    };
  },
  comments(videoId: string, cursor: TikTokCursor | null | undefined, maxCount: number): Record<string, unknown> {
    // Top-level comments only (`include_replies` defaults to false), public ones, newest first.
    const c = intCursor(cursor);
    return {
      video_id: videoId,
      max_count: clampInt(maxCount, 1, COMMENT_PAGE_MAX),
      sort_field: "create_time",
      sort_order: "desc",
      status: "PUBLIC",
      ...(c !== null ? { cursor: c } : {}),
    };
  },
  reply(videoId: string, commentId: string, text: string): Record<string, unknown> {
    return { video_id: videoId, comment_id: commentId, text: clip(text, COMMENT_REPLY_MAX) };
  },
};

// ---------------------------------------------------------------- answer parsing

/**
 * The data of one tool answer. Reads `result.structuredContent` when present, else the first text
 * part of `result.content` as JSON. `result.isError` and a TikTok envelope with a non-zero `code`
 * throw a TikTokCallError. A Business API envelope `{code, message, request_id, data}` is unwrapped
 * to its `data`.
 */
export function toolData(result: unknown): Record<string, unknown> {
  if (!isObject(result)) throw new TikTokCallError("TikTok answered with no tool result", "unknown");
  const text = firstText(result.content);
  if (result.isError === true) throw toolErrorFromText(text ?? "the tool reported an error");
  let payload: unknown = isObject(result.structuredContent) ? result.structuredContent : undefined;
  if (payload === undefined && text !== null) payload = parseJson(text);
  if (payload === undefined) {
    // Not the JSON envelope: no `code: 0` to read, so the outcome is unclear (a reply may exist).
    throw new TikTokCallError("TikTok answer could not be read as JSON", "unknown");
  }
  return unwrapEnvelope(payload);
}

function unwrapEnvelope(payload: unknown): Record<string, unknown> {
  if (!isObject(payload)) return { _value: payload };
  const looksLikeEnvelope = "code" in payload && ("data" in payload || "message" in payload || "request_id" in payload);
  if (looksLikeEnvelope) {
    const code = Number(payload.code);
    if (Number.isFinite(code) && code !== 0) throw errorFromCode(code, str(payload.message) ?? "", undefined);
    return isObject(payload.data) ? payload.data : {};
  }
  // `{data: {...}}` with nothing else, or `{result: {...}}`: the data is inside.
  const keys = Object.keys(payload);
  if (keys.length === 1 && (keys[0] === "data" || keys[0] === "result") && isObject(payload[keys[0]!])) {
    return unwrapEnvelope(payload[keys[0]!]);
  }
  return payload;
}

/** The connected account: `{username, display_name, profile_image, is_business_account}`. */
export function parseProfile(data: Record<string, unknown>): TikTokProfile {
  const p = isObject(data.user) ? data.user : data;
  const username = str(p.username);
  const business = p.is_business_account;
  return {
    accountKey: username ? username.trim().toLowerCase() : null,
    username,
    displayName: str(p.display_name),
    avatarUrl: str(p.profile_image),
    isBusinessAccount: typeof business === "boolean" ? business : null,
  };
}

/** A page of the account's videos: `{videos: [...], cursor: <unix ms>, has_more}`. */
export function parseVideoPage(data: Record<string, unknown>): TikTokPage<TikTokVideo> {
  const items: TikTokVideo[] = [];
  for (const v of arr(data.videos) ?? []) {
    if (!isObject(v)) continue;
    const id = str(v.item_id);
    if (!id) continue;
    const likes = num(v.likes);
    const comments = num(v.comments);
    items.push({
      id,
      caption: str(v.caption) ?? "",
      thumbnailUrl: str(v.thumbnail_url),
      permalink: withoutQuery(str(v.share_url)),
      createTime: seconds(v.create_time),
      ...(likes !== null ? { likeCount: likes } : {}),
      ...(comments !== null ? { commentCount: comments } : {}),
    });
  }
  return { items, hasMore: data.has_more === true, cursor: cursorOf(data.cursor) };
}

/**
 * A page of comments: `{comments: [...], cursor, has_more}`. Each comment: comment_id, video_id,
 * text, create_time (a string of unix seconds), username, display_name, user_id,
 * unique_identifier, owner, status, and `parent_comment_id` ONLY on a reply. TikTok does not
 * de-duplicate past 500 comments, so a comment id seen twice is kept once.
 */
export function parseCommentPage(data: Record<string, unknown>, videoId: string): TikTokPage<TikTokComment> {
  const items: TikTokComment[] = [];
  const seen = new Set<string>();
  for (const c of arr(data.comments) ?? []) {
    if (!isObject(c)) continue;
    const id = str(c.comment_id);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    items.push({
      id,
      videoId: str(c.video_id) ?? videoId,
      text: str(c.text) ?? "",
      createTime: seconds(c.create_time),
      commenterId: str(c.user_id),
      username: str(c.username) ?? str(c.display_name),
      isOwner: c.owner === true,
      isReply: str(c.parent_comment_id) !== null,
      isHidden: typeof c.status === "string" && c.status.toUpperCase() === "HIDDEN",
    });
  }
  return { items, hasMore: data.has_more === true, cursor: cursorOf(data.cursor) };
}

/** The answer to a reply (not seen live yet): any code 0 is success; `data.comment_id` if given. */
export function parseReply(data: Record<string, unknown>): { replyId: string | null } {
  const inner = isObject(data.comment) ? data.comment : data;
  return { replyId: str(inner.comment_id) ?? str(inner.reply_id) };
}

// ---------------------------------------------------------------- failure classification

const AUTH_CODES = new Set([40102, 40104, 40105]);
const RATE_LIMIT_CODES = new Set([40100]);
const PERMANENT_CODES = new Set([40002, 40007]);
const NOT_SUPPORTED_RE = /business account|not a business|account type|personal account|creator account|unsupported account|not supported for this account/i;
const PERMANENT_RE = /not found|does not exist|has been deleted|was deleted|invalid (comment|video)|comment (is )?(unavailable|closed)/i;
const RATE_RE = /rate.?limit|too many requests|request(s)? too frequent|frequency/i;
const AUTH_RE = /unauthori[sz]ed|access.?token|token (is )?(invalid|expired)|invalid token|expired token/i;
const UNCLEAR_RE = /time.?out|timed out|internal (server )?error|unknown error|system error|service unavailable|try again later|\b5\d\d\b/i;

export function errorFromCode(code: number, message: string, status: number | undefined): TikTokCallError {
  const text = `TikTok code ${code}${message ? `: ${message}` : ""}`.slice(0, 300);
  if (RATE_LIMIT_CODES.has(code) || RATE_RE.test(message)) return new TikTokCallError(text, "rate_limit", { status, code });
  if (AUTH_CODES.has(code)) return new TikTokCallError(text, "auth", { status, code });
  if (code >= 50000) return new TikTokCallError(text, "unknown", { status, code });
  return new TikTokCallError(text, "refused", {
    status,
    code,
    permanent: PERMANENT_CODES.has(code) || PERMANENT_RE.test(message),
    notSupported: NOT_SUPPORTED_RE.test(message),
  });
}

/** A tool answer with `isError: true`. The text may itself be a TikTok envelope. */
export function toolErrorFromText(text: string): TikTokCallError {
  const parsed = parseJson(text);
  if (isObject(parsed) && "code" in parsed && Number.isFinite(Number(parsed.code)) && Number(parsed.code) !== 0) {
    return errorFromCode(Number(parsed.code), str(parsed.message) ?? "", undefined);
  }
  const msg = text.slice(0, 300);
  if (RATE_RE.test(text)) return new TikTokCallError(msg, "rate_limit");
  if (AUTH_RE.test(text)) return new TikTokCallError(msg, "auth");
  if (UNCLEAR_RE.test(text)) return new TikTokCallError(msg, "unknown");
  return new TikTokCallError(msg, "refused", { permanent: PERMANENT_RE.test(text), notSupported: NOT_SUPPORTED_RE.test(text) });
}

// ---------------------------------------------------------------- the client

export interface McpClientOptions {
  base?: string;
  /** For tests only. Default: the runtime's fetch, called as a plain function (see globalFetch). */
  fetcher?: typeof fetch;
  timeoutMs?: number;
}

interface RpcAnswer {
  result?: unknown;
  error?: { code?: number; message?: string };
}

export class McpTikTokClient implements TikTokClient {
  private sessionId: string | null = null;
  private initialized = false;
  private nextId = 1;
  private readonly base: string;
  private readonly fetcher: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly accessToken: string,
    opts: McpClientOptions = {},
  ) {
    this.base = opts.base ?? TIKTOK_MCP_BASE;
    // Never the bare global stored on `this`: workerd throws "Illegal invocation" (globalFetch).
    this.fetcher = opts.fetcher ?? globalFetch;
    this.timeoutMs = opts.timeoutMs ?? CALL_TIMEOUT_MS;
  }

  async getProfile(): Promise<TikTokProfile> {
    return parseProfile(await this.callTool(TIKTOK_TOOLS.profile, toolArgs.profile()));
  }

  async listVideos(cursor?: TikTokCursor | null, maxCount = VIDEO_PAGE_MAX): Promise<TikTokPage<TikTokVideo>> {
    return parseVideoPage(await this.callTool(TIKTOK_TOOLS.videos, toolArgs.videos(cursor, maxCount)));
  }

  async listComments(videoId: string, cursor?: TikTokCursor | null, maxCount = COMMENT_PAGE_MAX): Promise<TikTokPage<TikTokComment>> {
    return parseCommentPage(await this.callTool(TIKTOK_TOOLS.comments, toolArgs.comments(videoId, cursor, maxCount)), videoId);
  }

  async replyToComment(videoId: string, commentId: string, text: string): Promise<{ replyId: string | null }> {
    return parseReply(await this.callTool(TIKTOK_TOOLS.reply, toolArgs.reply(videoId, commentId, text)));
  }

  /** One `tools/call`. Returns the tool's data (see toolData) or throws a TikTokCallError. */
  async callTool(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    let answer: RpcAnswer;
    try {
      answer = await this.rpc("tools/call", { name, arguments: args });
    } catch (e) {
      // A server that wants an MCP session refuses the call before doing anything: open one, retry once.
      if (!this.initialized && e instanceof TikTokCallError && e.kind === "refused" && /session|initiali[sz]/i.test(e.message)) {
        await this.initialize();
        answer = await this.rpc("tools/call", { name, arguments: args });
      } else {
        throw e;
      }
    }
    if (answer.error) throw rpcError(answer.error);
    return toolData(answer.result);
  }

  private async initialize(): Promise<void> {
    const answer = await this.rpc("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "chatmany", version: "1.0" },
    });
    if (answer.error) throw rpcError(answer.error);
    this.initialized = true;
    await this.post({ jsonrpc: "2.0", method: "notifications/initialized" }).catch(() => undefined);
  }

  private async rpc(method: string, params: unknown): Promise<RpcAnswer> {
    const id = this.nextId++;
    const res = await this.post({ jsonrpc: "2.0", id, method, params });
    const sid = res.headers.get("mcp-session-id");
    if (sid) this.sessionId = sid;
    const body = await res.text().catch(() => "");
    if (res.status === 401 || res.status === 403) throw new TikTokCallError(`TikTok refused the token (HTTP ${res.status})`, "auth", { status: res.status });
    if (res.status === 429) throw new TikTokCallError("TikTok rate limit (HTTP 429)", "rate_limit", { status: 429 });
    if (res.status >= 500) throw new TikTokCallError(`TikTok answered HTTP ${res.status}`, "unknown", { status: res.status });
    if (res.status >= 400) {
      throw new TikTokCallError(`TikTok refused the call (HTTP ${res.status}): ${body.slice(0, 200)}`, "refused", { status: res.status });
    }
    const message = readRpcBody(body, res.headers.get("content-type") ?? "", id);
    if (!message) throw new TikTokCallError(`TikTok answer could not be read (HTTP ${res.status})`, "unknown", { status: res.status });
    return message;
  }

  private async post(payload: unknown): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${this.accessToken}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "user-agent": "publik-chatmany-hosted/1.0",
    };
    if (this.sessionId) headers["mcp-session-id"] = this.sessionId;
    if (this.initialized) headers["mcp-protocol-version"] = MCP_PROTOCOL_VERSION;
    const f = this.fetcher;
    try {
      return await f(this.base, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      // No answer at all: TikTok may or may not have acted on it.
      throw new TikTokCallError(`TikTok did not answer (${e instanceof Error ? e.name : "error"})`, "unknown");
    }
  }
}

/** A JSON-RPC error object. Server-side (-32603) and unknown codes are unclear; the rest refused. */
function rpcError(err: { code?: number; message?: string }): TikTokCallError {
  const message = `MCP error ${err.code ?? "?"}: ${err.message ?? ""}`.slice(0, 300);
  const text = err.message ?? "";
  if (RATE_RE.test(text)) return new TikTokCallError(message, "rate_limit", { code: err.code });
  if (AUTH_RE.test(text)) return new TikTokCallError(message, "auth", { code: err.code });
  if (err.code === -32603 || UNCLEAR_RE.test(text)) return new TikTokCallError(message, "unknown", { code: err.code });
  return new TikTokCallError(message, "refused", { code: err.code, notSupported: NOT_SUPPORTED_RE.test(text) });
}

/** The JSON-RPC message with this id, from a JSON body or a text/event-stream body. */
export function readRpcBody(body: string, contentType: string, id: number): RpcAnswer | null {
  const candidates: unknown[] = [];
  if (contentType.includes("text/event-stream") || /^\s*(event|data|id):/m.test(body) && !body.trim().startsWith("{")) {
    for (const block of body.split(/\r?\n\r?\n/)) {
      const data = block
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).replace(/^ /, ""))
        .join("\n");
      if (data) candidates.push(parseJson(data));
    }
  } else {
    const parsed = parseJson(body);
    if (Array.isArray(parsed)) candidates.push(...parsed);
    else candidates.push(parsed);
  }
  const messages = candidates.filter(
    (m): m is Record<string, unknown> => isObject(m) && ("result" in m || "error" in m),
  );
  const mine = messages.find((m) => m.id === id) ?? messages[0];
  if (!mine) return null;
  return {
    ...("result" in mine ? { result: mine.result } : {}),
    ...(isObject(mine.error) ? { error: { code: num(mine.error.code) ?? undefined, message: str(mine.error.message) ?? undefined } } : {}),
  };
}

// ---------------------------------------------------------------- helpers

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function arr(v: unknown): unknown[] | null {
  return Array.isArray(v) ? v : null;
}

function str(v: unknown): string | null {
  if (typeof v === "string") return v.trim() === "" ? null : v;
  if (typeof v === "number" && Number.isFinite(v)) return String(v);
  return null;
}

function num(v: unknown): number | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
  return null;
}

/** Unix seconds from seconds or milliseconds, as a number or a string. 0 when unreadable. */
function seconds(v: unknown): number {
  const n = num(v);
  if (n === null || n <= 0) return 0;
  return n > 1e12 ? Math.floor(n / 1000) : Math.floor(n);
}

/** The cursor as the integer the tools take, or null for "from the start". */
function intCursor(v: TikTokCursor | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.floor(n) : null;
}

/** A share URL without its tracking query string. */
function withoutQuery(url: string | null): string | null {
  if (!url) return null;
  const i = url.search(/[?#]/);
  return i >= 0 ? url.slice(0, i) : url;
}

function cursorOf(v: unknown): TikTokCursor | null {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v !== "") return v;
  return null;
}

function firstText(content: unknown): string | null {
  if (!Array.isArray(content)) return null;
  for (const part of content) {
    if (isObject(part) && part.type === "text" && typeof part.text === "string") return part.text;
  }
  return null;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function clampInt(n: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, Math.floor(Number.isFinite(n) ? n : max)));
}

function clip(s: string, max: number): string {
  const chars = [...s];
  return chars.length <= max ? s : chars.slice(0, max - 1).join("") + "…";
}
