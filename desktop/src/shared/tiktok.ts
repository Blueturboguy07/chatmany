/**
 * TikTok in chatmany (desktop 0.1.6): the shapes publik answers with, and
 * every word the app shows that names TikTok. This file and shared/ownApp.ts
 * are the only files that may name another company's app (test/surface.test.ts).
 *
 * What a TikTok automation is: a comment on one chosen TikTok video has a
 * keyword, and chatmany posts ONE public reply under that comment. TikTok
 * gives apps no direct messages, so there is no DM, no link step, no follow
 * ask and no email ask on this side. The app says that once, on the connect
 * card, and promises no DM anywhere else.
 *
 * Routes (publik app/api/v1/chatmany/tiktok/*, and the workspace proxy):
 *   POST /api/v1/chatmany/tiktok/connect-url        {url, connect_id, expires_at}
 *   GET  /api/v1/chatmany/tiktok/status[?connect_id=] the status below, plus `connect`
 *   POST /api/v1/chatmany/tiktok/disconnect         {ok, deleted}
 *   GET  /api/v1/chatmany/api/tiktok/media          {media: TikTokVideo[]}
 *   GET  /api/v1/chatmany/api/{campaigns,dashboard,contacts,contacts/export}?platform=tiktok
 */
import type { ApiResult, TikTokStatusAnswer } from "./bridge";
import { UNAVAILABLE, plainError } from "./messages";

export const PLATFORMS = ["instagram", "tiktok"] as const;
export type Platform = (typeof PLATFORMS)[number];

export function isPlatform(value: unknown): value is Platform {
  return value === "instagram" || value === "tiktok";
}

export const TIKTOK = "TikTok";
export const PLATFORM_NAME: Record<Platform, string> = { instagram: "Instagram", tiktok: TIKTOK };

/** The sign-in gate's product line. */
export const APP_LINE = "chatmany answers comments on Instagram and TikTok.";

// ---------- shapes ----------

/** GET /api/v1/chatmany/tiktok/status, read strictly by the main process (main/chatmany.ts). */
export type TikTokStatusView = { connected: false } | TikTokConnectedStatus;

export interface TikTokConnectedStatus {
  connected: true;
  username: string | null;
  display_name: string | null;
  /** https only; null when publik sent none. */
  avatar_url: string | null;
  /** Read but never shown: a normal creator account connects too. */
  is_business_account: boolean | null;
  /** Unix seconds: when the connection ends unless it is used. */
  expires_at: number;
  /** `needs_reconnect`: TikTok ended the connection. `paused_credit`: the publik balance is empty. */
  status: "active" | "needs_reconnect" | "paused_credit";
  paused_reason: string | null;
}

/** One video, in the field names of Instagram's media list. Thumbnail links are signed and expire: never stored. */
export interface TikTokVideo {
  id: string;
  caption?: string | null;
  media_type?: string;
  media_url?: string | null;
  thumbnail_url?: string | null;
  permalink?: string | null;
  like_count?: number;
  comments_count?: number;
}

/** A TikTok automation as the service stores it (contract 3.2). `since` is set by the service on the first save. */
export interface TikTokCampaign {
  campaign_id: string;
  name?: string;
  platform: "tiktok";
  media_id: string;
  keywords: string[];
  exclude?: string[];
  public_reply: { enabled: true; texts: string[] };
  since?: number;
}

export interface TikTokCampaignRow extends TikTokCampaign {
  active: boolean;
  archived: boolean;
  /** Unix seconds. */
  updated_at: number;
}

// ---------- connecting ----------

/** How one TikTok connect ended, as GET /api/v1/chatmany/tiktok/status?connect_id= reports it. */
export const TIKTOK_CONNECT_ERRORS = ["cancelled", "expired", "account_connected_elsewhere", "tiktok_account_not_supported", "failed"] as const;
export type TikTokConnectError = (typeof TIKTOK_CONNECT_ERRORS)[number];

export function isTikTokConnectError(value: unknown): value is TikTokConnectError {
  return typeof value === "string" && (TIKTOK_CONNECT_ERRORS as readonly string[]).includes(value);
}

/**
 * publik's words for each code (contract section 4), except `expired`: the app says the
 * desktop contract's sentence, the same one it shows when publik no longer knows the connect.
 */
export const TIKTOK_CONNECT_ERROR_TEXT: Record<TikTokConnectError, string> = {
  // TikTok's Cancel and its "Switch account" both end the session the same way.
  cancelled: "TikTok did not finish the connection. If you changed the account in TikTok, press Try again.",
  expired: "The link expired. Press Connect TikTok again.",
  account_connected_elsewhere: "This TikTok account is already connected to a different publik account. Disconnect it there first, then connect it here.",
  tiktok_account_not_supported: "TikTok did not let this account connect. If the account is private or restricted, change that in TikTok, then press Try again.",
  failed: "TikTok did not finish connecting this account. Try again in a moment.",
};

export const TIKTOK_TIMEOUT_TEXT = "TikTok did not answer in 10 minutes. Press Try again.";
export const TIKTOK_CONNECTED_TEXT = "TikTok is connected.";
export const TIKTOK_DISCONNECTED_TEXT = "TikTok is disconnected. publik deleted your TikTok automations and people.";

export const TIKTOK_CONNECT = {
  title: "Connect TikTok",
  body: "chatmany answers comments on your TikTok videos. When a comment has your keyword, chatmany posts your reply under it.",
  /** The one place the app says it: TikTok has no DMs for apps. */
  publicReply: "TikTok does not let apps send direct messages. The reply is public.",
  reads: "chatmany reads your videos and their comments, and posts the replies you write.",
  appName: "TikTok shows the name “Organic Social MCP” on its permission screen. That is TikTok’s connection for apps like chatmany.",
  password: "You approve access on TikTok’s own page, in your browser. publik never sees your TikTok password.",
  button: "Connect TikTok",
  retry: "Try again",
} as const;

export const TIKTOK_WAITING = {
  title: "Finish in your browser",
  body: "chatmany opened TikTok in your browser. Approve access there. This window continues when TikTok is connected.",
  status: "Waiting for TikTok…",
  help: "Finish on the TikTok page that chatmany opened. Did that page close, or did it stop? Start again with a new link.",
  reopen: "Open the link again",
  reopened: "Opened the TikTok link again in your browser.",
  restart: "Start again",
  stop: "Stop waiting",
} as const;

// ---------- the workspace ----------

export const TIKTOK_LOAD_FAILED = "TikTok didn’t load.";
export const TIKTOK_NOT_CONNECTED_TEXT = "TikTok is not connected. Connect it first.";
export const TIKTOK_RECONNECT_TITLE = "TikTok ended this connection, so your TikTok automations are paused.";
export const TIKTOK_ACCOUNT_LINE = "TikTok · connected to publik";
export const TIKTOK_NO_VIDEOS = "This account has no videos yet. Post on TikTok first, then try again.";

/** Shown when the TikTok status says the balance is empty and publik sent no notice of its own. */
export const TIKTOK_PAUSED_NOTICE = {
  title: "Replies are paused. Your publik balance is empty.",
  body: "chatmany posts no replies on TikTok while your balance is empty.",
} as const;

export const TIKTOK_ACCOUNT = {
  title: "TikTok",
  disconnectTitle: "Disconnect TikTok",
  notConnected: "TikTok is not connected.",
  statusFailed: "The TikTok connection didn’t load.",
  dialogTitle: "Disconnect TikTok?",
  dialogBody: "This removes your TikTok automations and people from chatmany. Your TikTok account does not change.",
  confirm: "Yes, disconnect TikTok",
} as const;

// ---------- Instagram's Disconnect ----------

/** The 0.1.5 toast after Instagram's Disconnect, word for word. */
export const INSTAGRAM_DISCONNECTED_TEXT = "Disconnected. publik deleted your automations, their numbers and the people list.";
/** The same toast while TikTok is connected: publik removed the Instagram side only. */
export const INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT = "Instagram is disconnected. publik deleted your Instagram automations, their numbers and the people list. TikTok stays connected.";

/**
 * The toast after Instagram's Disconnect. `readTikTok` asks publik for the TikTok status once,
 * after the disconnect; only a read that says connected changes the 0.1.5 sentence. A failed
 * read counts as not connected.
 */
export async function instagramDisconnectedText(readTikTok: () => Promise<ApiResult<TikTokStatusAnswer>>): Promise<string> {
  try {
    const res = await readTikTok();
    return res.ok && res.data?.connected === true ? INSTAGRAM_DISCONNECTED_TIKTOK_STAYS_TEXT : INSTAGRAM_DISCONNECTED_TEXT;
  } catch {
    return INSTAGRAM_DISCONNECTED_TEXT;
  }
}

// ---------- errors ----------

/** A failed TikTok request in plain words. The codes every chatmany route shares keep their words. */
export function tiktokPlainError(status: number, error?: unknown): string {
  const code = typeof error === "string" ? error : "";
  const shared = ["invalid_api_key", "key_revoked", "not_signed_in", "wrong_app", "rate_limited", "rate_limit_exceeded", UNAVAILABLE];
  if (status === 0 || status === 401 || status === 429 || shared.includes(code)) return plainError(status, code);
  if (code === "not_connected" || code === "not connected") return TIKTOK_NOT_CONNECTED_TEXT;
  if (isTikTokConnectError(code) && code !== "failed") return TIKTOK_CONNECT_ERROR_TEXT[code];
  if (code === "tiktok_not_configured") return "chatmany cannot connect TikTok yet. Try again later.";
  if (code === "body_too_large") return "That automation is too long to save. Shorten the replies.";
  if (status === 400 && code) return tiktokCampaignErrorWords(code);
  if (status === 404 || status === 405) return "publik cannot do this for TikTok yet. Try again later.";
  return plainError(status, code);
}

/** The service's validation messages for a TikTok automation, in the builder's words. */
function tiktokCampaignErrorWords(code: string): string {
  if (/not connected/i.test(code)) return TIKTOK_NOT_CONNECTED_TEXT;
  if (/media_id/.test(code)) return "Pick the video this automation watches.";
  if (/keywords/.test(code)) return "Add at least one keyword.";
  if (/exclude/.test(code)) return "Check the words to skip: separate them with commas.";
  if (/public_reply|texts/.test(code)) return "Check your replies: write 1 to 5, each 150 characters or fewer.";
  if (/campaign_id/.test(code)) return "That automation is missing its id. Close it and try again.";
  if (/invalid JSON|invalid_json/i.test(code)) return "That request was not readable. Try again.";
  return "That did not save. Check the automation and try again.";
}
