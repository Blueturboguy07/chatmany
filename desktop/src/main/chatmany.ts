import type { ApiResult, AppBilling, ConnectProgress, ConnectStarted, StatusAnswer, TikTokConnectProgress, TikTokStatusAnswer } from "../shared/bridge";
import { CONNECT_ERROR_TEXT, OFFLINE_TEXT, isConnectError, plainError } from "../shared/messages";
import { TOKEN_SHAPE, TOKEN_SHAPE_TEXT } from "../shared/ownApp";
import { TIKTOK_CONNECT_ERROR_TEXT, isTikTokConnectError, tiktokPlainError, type Platform, type TikTokStatusView } from "../shared/tiktok";

/**
 * chatmany's calls to publik, made by the main process with the install key.
 * Routes (publik app/api/v1/chatmany/*):
 *
 *   GET  /api/v1/chatmany/status[?connect_id=]   the connected account (and how one connect is going)
 *   POST /api/v1/chatmany/connect-url            a one-time Instagram consent link
 *   POST /api/v1/chatmany/connect-token          connect with a token from the creator's own Meta app
 *   POST /api/v1/chatmany/disconnect             disconnect and delete everything
 *   *    /api/v1/chatmany/api/<path>             the workspace (same allow-list as the web page)
 *   GET  /api/v1/chatmany/tiktok/status[?connect_id=]  the TikTok connection (and how one connect is going)
 *   POST /api/v1/chatmany/tiktok/connect-url     a one-time TikTok consent link
 *   POST /api/v1/chatmany/tiktok/disconnect      disconnect TikTok only
 *
 * Never throws: every failure comes back as `{ok:false, status, error, message}`
 * with the message in plain words. A 401 or a "not signed in" answer tells
 * the gate, which shows Sign in with publik again.
 */
export interface ClientDeps {
  origin: string;
  fetch: typeof fetch;
  /** The key, or null while the gate is not passed. */
  key(): string | null;
  isOnline(): boolean;
  onAuthLost(kind: "revoked" | "signed_out"): void;
}

const TIMEOUT_MS = 25_000;
const CONNECT_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Hosts an Instagram consent page lives on. The connect link must be one of these, over https. */
const CONSENT_HOSTS = new Set(["www.instagram.com", "instagram.com", "api.instagram.com", "www.facebook.com", "facebook.com", "m.facebook.com"]);

/**
 * Hosts a TikTok consent page lives on: TikTok's MCP authorize page (business-api), which
 * sends the person on to www.tiktok.com.
 */
const TIKTOK_CONSENT_HOSTS = new Set(["business-api.tiktok.com", "www.tiktok.com"]);

export function isTikTokConsentUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && TIKTOK_CONSENT_HOSTS.has(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

export function isConsentUrl(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  try {
    const url = new URL(raw);
    return url.protocol === "https:" && CONSENT_HOSTS.has(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

type Json = Record<string, unknown>;

/** The words for a failed request: the Instagram ones (shared/messages.ts) or the TikTok ones. */
type Words = (status: number, code: string) => string;

function codeOf(body: unknown): string {
  if (!body || typeof body !== "object") return "";
  const e = (body as Json).error;
  if (typeof e === "string") return e;
  if (e && typeof e === "object" && typeof (e as Json).type === "string") return (e as Json).type as string;
  return "";
}

export const NOT_SIGNED_IN = { ok: false, status: 401, error: "not_signed_in", message: "Sign in with publik first." } as const satisfies ApiResult<never>;

export class ChatmanyClient {
  constructor(private readonly deps: ClientDeps) {}

  private async call<T>(method: "GET" | "POST", path: string, init: { query?: string; body?: unknown; text?: boolean; words?: Words } = {}): Promise<ApiResult<T>> {
    const key = this.deps.key();
    if (!key) return NOT_SIGNED_IN;
    const url = `${this.deps.origin}/api/v1/chatmany/${path}${init.query ? `?${init.query}` : ""}`;
    let res: Response;
    try {
      res = await this.deps.fetch(url, {
        method,
        headers: {
          authorization: `Bearer ${key}`,
          accept: init.text ? "text/csv" : "application/json",
          ...(init.body !== undefined ? { "content-type": "application/json" } : {}),
        },
        body: init.body === undefined ? undefined : JSON.stringify(init.body),
        redirect: "error",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch {
      // No answer at all (no network, refused, timed out): never a refusal by publik.
      const offline = !this.deps.isOnline();
      return { ok: false, status: 0, error: offline ? "offline" : "unreachable", message: offline ? OFFLINE_TEXT : (init.words ?? plainError)(0, "") };
    }

    if (res.ok && init.text) return { ok: true, data: (await res.text()) as T };
    let body: unknown = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    if (res.ok) return { ok: true, data: body as T };

    const code = codeOf(body);
    if (res.status === 401) this.deps.onAuthLost("revoked");
    else if (res.status === 403 && code === "not_signed_in") this.deps.onAuthLost("signed_out");
    return { ok: false, status: res.status, error: code || `http_${res.status}`, message: (init.words ?? plainError)(res.status, code) };
  }

  async status(connectId?: string): Promise<ApiResult<StatusAnswer>> {
    const query = connectId && CONNECT_ID.test(connectId) ? `connect_id=${encodeURIComponent(connectId)}` : undefined;
    const res = await this.call<StatusAnswer>("GET", "status", { query });
    if (!res.ok) return res;
    const { billing: rawBilling, ...rest } = res.data as StatusAnswer & { billing?: unknown };
    const connect = rest.connect ? readProgress(rest.connect) : undefined;
    const billing = rawBilling === undefined ? undefined : readBilling(rawBilling);
    return { ok: true, data: { ...rest, ...(connect ? { connect } : {}), ...(billing !== undefined ? { billing } : {}) } as StatusAnswer };
  }

  /** The Instagram link, checked to be Instagram's own consent page. */
  async connectUrl(): Promise<ApiResult<ConnectStarted & { url: string }>> {
    const res = await this.call<{ url?: unknown; connect_id?: unknown; expires_at?: unknown }>("POST", "connect-url", { body: {} });
    if (!res.ok) return res;
    const { url, connect_id, expires_at } = res.data;
    if (!isConsentUrl(url) || typeof connect_id !== "string" || !CONNECT_ID.test(connect_id)) {
      return { ok: false, status: 502, error: "bad_connect_url", message: plainError(502) };
    }
    return { ok: true, data: { url, connect_id, expires_at: typeof expires_at === "number" ? expires_at : 0 } };
  }

  /**
   * Connect with a token from the creator's own Meta app (publik checks it with Instagram and
   * keeps it encrypted). A text that cannot be a token is refused here and never leaves the computer.
   */
  async connectToken(raw: unknown): Promise<ApiResult<{ ok: boolean }>> {
    const token = typeof raw === "string" ? raw.trim() : "";
    if (!TOKEN_SHAPE.test(token)) return { ok: false, status: 400, error: "bad_token", message: TOKEN_SHAPE_TEXT };
    const res = await this.call<{ ok?: unknown }>("POST", "connect-token", { body: { token } });
    if (!res.ok) return res;
    return { ok: true, data: { ok: res.data?.ok === true } };
  }

  disconnect(): Promise<ApiResult<{ ok: boolean; deleted: boolean }>> {
    return this.call("POST", "disconnect", { body: {} });
  }

  /**
   * `path` and `query` were checked against the allow-list (shared/bridge.ts allowedApiPath).
   * `platform` "tiktok" (or a TikTok path, query or automation) picks the TikTok words for a failure.
   */
  api<T>(path: string, query: string, method: "GET" | "POST", body?: unknown, platform?: Platform): Promise<ApiResult<T>> {
    const words = isTikTokCall(path, query, body, platform) ? tiktokPlainError : undefined;
    return this.call<T>(method, `api/${path}`, { query: query || undefined, body: method === "POST" ? (body ?? {}) : undefined, words });
  }

  /** The people list as CSV. `platform` "tiktok": the TikTok people (publik's proxy allows the key here). */
  exportCsv(campaignId: string | null, platform?: Platform): Promise<ApiResult<string>> {
    const params = new URLSearchParams();
    if (campaignId) params.set("campaign_id", campaignId);
    if (platform) params.set("platform", platform);
    const query = params.toString() || undefined;
    return this.call<string>("GET", "api/contacts/export", { query, text: true, words: platform === "tiktok" ? tiktokPlainError : undefined });
  }

  async tiktokStatus(connectId?: string): Promise<ApiResult<TikTokStatusAnswer>> {
    const query = connectId && CONNECT_ID.test(connectId) ? `connect_id=${encodeURIComponent(connectId)}` : undefined;
    const res = await this.call<unknown>("GET", "tiktok/status", { query, words: tiktokPlainError });
    if (!res.ok) return res;
    const raw = res.data && typeof res.data === "object" ? (res.data as Json) : {};
    const status = readTikTokStatus(raw);
    return { ok: true, data: raw.connect === undefined ? status : { ...status, connect: readTikTokProgress(raw.connect) } };
  }

  /** The TikTok link, checked to be TikTok's own consent page. */
  async tiktokConnectUrl(): Promise<ApiResult<ConnectStarted & { url: string }>> {
    const res = await this.call<{ url?: unknown; connect_id?: unknown; expires_at?: unknown }>("POST", "tiktok/connect-url", { body: {}, words: tiktokPlainError });
    if (!res.ok) return res;
    const { url, connect_id, expires_at } = res.data ?? {};
    if (!isTikTokConsentUrl(url) || typeof connect_id !== "string" || !CONNECT_ID.test(connect_id)) {
      return { ok: false, status: 502, error: "bad_connect_url", message: tiktokPlainError(502) };
    }
    return { ok: true, data: { url, connect_id, expires_at: typeof expires_at === "number" ? expires_at : 0 } };
  }

  tiktokDisconnect(): Promise<ApiResult<{ ok: boolean; deleted: boolean }>> {
    return this.call("POST", "tiktok/disconnect", { body: {}, words: tiktokPlainError });
  }
}

function isTikTokCall(path: string, query: string, body: unknown, platform: unknown): boolean {
  if (platform === "tiktok" || path.startsWith("tiktok/")) return true;
  if (new URLSearchParams(query).get("platform") === "tiktok") return true;
  const campaign = body && typeof body === "object" ? (body as Json).campaign : null;
  return Boolean(campaign && typeof campaign === "object" && (campaign as Json).platform === "tiktok");
}

/**
 * publik's TikTok status, read strictly: anything but `connected: true` is "not connected";
 * an avatar that is not https is dropped; a status the app does not know reads as active.
 */
export function readTikTokStatus(raw: unknown): TikTokStatusView {
  if (!raw || typeof raw !== "object" || (raw as Json).connected !== true) return { connected: false };
  const s = raw as Json;
  const text = (v: unknown): string | null => (typeof v === "string" && v.trim() !== "" ? v : null);
  const avatar = typeof s.avatar_url === "string" && /^https:\/\//i.test(s.avatar_url) ? s.avatar_url : null;
  return {
    connected: true,
    username: text(s.username),
    display_name: text(s.display_name),
    avatar_url: avatar,
    is_business_account: typeof s.is_business_account === "boolean" ? s.is_business_account : null,
    expires_at: typeof s.expires_at === "number" && Number.isFinite(s.expires_at) ? s.expires_at : 0,
    status: s.status === "needs_reconnect" || s.status === "paused_credit" ? s.status : "active",
    paused_reason: text(s.paused_reason),
  };
}

/** publik's TikTok `connect` field, read strictly: an unknown shape is "unknown", never a success. */
export function readTikTokProgress(raw: unknown): TikTokConnectProgress {
  if (!raw || typeof raw !== "object") return { state: "unknown" };
  const p = raw as Json;
  if (p.state === "waiting") return { state: "waiting" };
  if (p.state === "connected") return { state: "connected" };
  if (p.state === "failed") {
    const error = isTikTokConnectError(p.error) ? p.error : "failed";
    return { state: "failed", error, message: TIKTOK_CONNECT_ERROR_TEXT[error] };
  }
  return { state: "unknown" };
}

/** publik's `connect` field, read strictly: an unknown shape is "unknown", never a success. */
/**
 * The billing part of a status answer, read strictly: shares clamped to 0..1,
 * sentences short and without an amount. Anything else is null (the window
 * then leaves the notice and the box out), so a wrong answer can never put a
 * dollar figure on screen.
 */
export function readBilling(raw: unknown): AppBilling | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const u = (b.usage && typeof b.usage === "object" ? b.usage : null) as Record<string, unknown> | null;
  if (typeof b.can_pay !== "boolean" || !u) return null;
  const share = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? Math.min(1, Math.max(0, v)) : null);
  const words = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 400 && !/[$€£¥]|\bUSD\b|\bcents?\b/i.test(v) ? v : null);
  const headline = words(u.headline);
  const cost = words(u.cost);
  if (!headline || !cost) return null;
  const n = (b.notice && typeof b.notice === "object" ? b.notice : null) as Record<string, unknown> | null;
  const notice = n && words(n.title) && words(n.body) ? { title: words(n.title)!, body: words(n.body)! } : null;
  if (!b.can_pay && !notice) return null;
  const resets = typeof u.resets_at === "string" && !Number.isNaN(Date.parse(u.resets_at)) ? u.resets_at : null;
  return {
    can_pay: b.can_pay,
    notice: b.can_pay ? null : notice,
    usage: {
      hosting_share: share(u.hosting_share),
      used_share: share(u.used_share),
      resets_at: resets,
      prepaid_left_share: share(u.prepaid_left_share),
      headline,
      detail: u.detail === null || u.detail === undefined ? null : words(u.detail),
      cost,
    },
  };
}

export function readProgress(raw: unknown): ConnectProgress {
  if (!raw || typeof raw !== "object") return { state: "unknown" };
  const p = raw as Json;
  if (p.state === "waiting") return { state: "waiting" };
  if (p.state === "connected") return { state: "connected" };
  if (p.state === "failed") {
    const error = isConnectError(p.error) ? p.error : "failed";
    return { state: "failed", error, message: CONNECT_ERROR_TEXT[error] };
  }
  return { state: "unknown" };
}
