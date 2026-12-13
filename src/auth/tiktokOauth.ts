// TikTok Social MCP OAuth: a PUBLIC client (no secret) with PKCE S256, made by Dynamic Client
// Registration. The client id is a public value (env TIKTOK_CLIENT_ID).
//
//   authorize  GET  {BASE}/oauth/tiktok/authorize?response_type=code&resource={BASE}&client_id&
//                   redirect_uri&code_challenge&code_challenge_method=S256&state&scope=<6, spaces>
//   token      POST {BASE}/oauth/tiktok/token (form): authorization_code | refresh_token
//              -> {access_token, refresh_token, token_type, scope, expires_in: 86400,
//                  refresh_token_expires_in: 31536000}   (verified live 2026-12-12, both grants)
//   revoke     POST {BASE}/oauth/tiktok/revoke (form): token, client_id   (assumed RFC 7009)
//
// Web Crypto only (the Worker runtime is Cloudflare). Every fetch is the runtime's fetch called
// as a plain function (globalFetch): a stored `fetch` called as a method throws "Illegal
// invocation" in workerd. No token, code or verifier is ever logged or put in an error message.

import { TIKTOK_MCP_BASE } from "../api/tiktokMcp";
import { globalFetch } from "../tenant/metering";

/** The six scopes: profile, account type, video list, comment read and comment reply. */
export const TIKTOK_SCOPES = [
  "user.info.basic",
  "user.info.username",
  "user.account.type",
  "video.list",
  "comment.list",
  "comment.list.manage",
] as const;

/** TikTok's lives: access token 1 day, refresh token 1 year (used when an answer omits them). */
export const DEFAULT_ACCESS_SECONDS = 86_400;
export const DEFAULT_REFRESH_SECONDS = 365 * 86_400;

const TIMEOUT_MS = 15_000;

export interface TikTokTokenSet {
  accessToken: string;
  /** Null when a refresh answer gave no new one: keep the stored refresh token. */
  refreshToken: string | null;
  expiresIn: number;
  refreshExpiresIn: number | null;
  scope: string | null;
}

/**
 * Why a token call failed.
 *   invalid_grant  the code or refresh token is no good (used, expired, revoked): connect again
 *   not_supported  TikTok refuses this kind of account
 *   rejected       another refusal of the request (4xx)
 *   unavailable    no clear answer (network, 5xx, unreadable body)
 */
export type TikTokOAuthFailure = "invalid_grant" | "not_supported" | "rejected" | "unavailable";

export class TikTokOAuthError extends Error {
  constructor(
    message: string,
    readonly kind: TikTokOAuthFailure,
    readonly status: number | null,
  ) {
    super(message);
    this.name = "TikTokOAuthError";
  }
}

// ---------------------------------------------------------------- PKCE

/** base64url without padding (RFC 7636 appendix A). */
export function base64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A fresh verifier (43 characters from 32 random bytes) and its S256 challenge. */
export async function makePkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  return { verifier, challenge: await pkceChallenge(verifier) };
}

export async function pkceChallenge(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return base64Url(new Uint8Array(digest));
}

/** Hex SHA-256: how a state is stored (the state itself never is). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- authorize

export function buildTikTokAuthorizeUrl(opts: {
  clientId: string;
  redirectUri: string;
  state: string;
  challenge: string;
  base?: string;
}): string {
  const base = opts.base ?? TIKTOK_MCP_BASE;
  // Built by hand so the scope separator is %20 (a space), as verified; URLSearchParams would
  // write `+`, which TikTok also reads, but %20 cannot be read two ways.
  const params: Array<[string, string]> = [
    ["response_type", "code"],
    ["resource", base],
    ["client_id", opts.clientId],
    ["redirect_uri", opts.redirectUri],
    ["code_challenge", opts.challenge],
    ["code_challenge_method", "S256"],
    ["state", opts.state],
    ["scope", TIKTOK_SCOPES.join(" ")],
  ];
  return `${base}/oauth/tiktok/authorize?${params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&")}`;
}

// ---------------------------------------------------------------- token calls

export interface TokenCallOptions {
  base?: string;
  /** For tests only. Default: the runtime's fetch, called as a plain function. */
  fetcher?: typeof fetch;
}

/** Exchange the redirect's code (single use) with the verifier made for it. */
export function exchangeTikTokCode(
  opts: { clientId: string; code: string; verifier: string; redirectUri: string } & TokenCallOptions,
): Promise<TikTokTokenSet> {
  return tokenCall(opts, {
    grant_type: "authorization_code",
    code: opts.code,
    code_verifier: opts.verifier,
    redirect_uri: opts.redirectUri,
    client_id: opts.clientId,
  });
}

/** Roll the 1-day access token with the 1-year refresh token. The refresh token may rotate. */
export function refreshTikTokToken(opts: { clientId: string; refreshToken: string } & TokenCallOptions): Promise<TikTokTokenSet> {
  return tokenCall(opts, {
    grant_type: "refresh_token",
    refresh_token: opts.refreshToken,
    client_id: opts.clientId,
  });
}

/**
 * Revoke a token at TikTok (assumed RFC 7009). Best effort: true when TikTok answered 2xx, false
 * on any other answer or no answer. Never throws.
 */
export async function revokeTikTokToken(
  opts: { clientId: string; token: string; hint?: "access_token" | "refresh_token" } & TokenCallOptions,
): Promise<boolean> {
  const base = opts.base ?? TIKTOK_MCP_BASE;
  const form = new URLSearchParams({ token: opts.token, client_id: opts.clientId });
  if (opts.hint) form.set("token_type_hint", opts.hint);
  const f = opts.fetcher ?? globalFetch;
  try {
    const res = await f(`${base}/oauth/tiktok/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: form.toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function tokenCall(opts: TokenCallOptions, fields: Record<string, string>): Promise<TikTokTokenSet> {
  const base = opts.base ?? TIKTOK_MCP_BASE;
  const f = opts.fetcher ?? globalFetch;
  let res: Response;
  try {
    res = await f(`${base}/oauth/tiktok/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: new URLSearchParams(fields).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  } catch (e) {
    throw new TikTokOAuthError(`TikTok token endpoint did not answer (${e instanceof Error ? e.name : "error"})`, "unavailable", null);
  }
  const text = await res.text().catch(() => "");
  let body: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
  } catch {
    // keep {}: classified below by status
  }
  // Some TikTok answers wrap the fields in `data`.
  const data = body.data && typeof body.data === "object" ? (body.data as Record<string, unknown>) : body;

  if (!res.ok || typeof data.access_token !== "string" || !data.access_token) {
    throw classifyTokenFailure(res.status, body, data);
  }
  const expiresIn = Number(data.expires_in);
  const refreshIn = Number(data.refresh_token_expires_in);
  return {
    accessToken: data.access_token,
    refreshToken: typeof data.refresh_token === "string" && data.refresh_token ? data.refresh_token : null,
    expiresIn: Number.isFinite(expiresIn) && expiresIn > 0 ? Math.floor(expiresIn) : DEFAULT_ACCESS_SECONDS,
    refreshExpiresIn: Number.isFinite(refreshIn) && refreshIn > 0 ? Math.floor(refreshIn) : null,
    scope: typeof data.scope === "string" ? data.scope : null,
  };
}

const NOT_SUPPORTED_RE = /business account|account type|personal account|not supported for this account|unsupported account/i;

/** The failure kind from the status and the OAuth error body. The message never holds a secret. */
function classifyTokenFailure(status: number, body: Record<string, unknown>, data: Record<string, unknown>): TikTokOAuthError {
  const code = String(body.error ?? data.error ?? "");
  const description = String(body.error_description ?? data.error_description ?? body.message ?? data.message ?? "");
  const text = `TikTok token endpoint answered ${status}${code ? ` ${code}` : ""}${description ? `: ${description.slice(0, 200)}` : ""}`;
  if (NOT_SUPPORTED_RE.test(description)) return new TikTokOAuthError(text, "not_supported", status);
  if (status >= 500 || status === 0) return new TikTokOAuthError(text, "unavailable", status);
  if (code === "invalid_grant" || code === "invalid_token" || status === 401) return new TikTokOAuthError(text, "invalid_grant", status);
  // TikTok's Business API style: a numeric code for a bad or expired token.
  const numeric = Number(body.code ?? data.code);
  if (numeric === 40104 || numeric === 40105) return new TikTokOAuthError(text, "invalid_grant", status);
  if (status >= 400) return new TikTokOAuthError(text, "rejected", status);
  // A 2xx with no access token: unreadable.
  return new TikTokOAuthError(text, "unavailable", status);
}
