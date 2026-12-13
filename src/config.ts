// Config loading + validation (Section 7). A campaign is authored in the UI (campaigns table)
// or imported from config.json. Both funnel through validateCampaign so the engine can trust
// the shape. Validation fails loudly on missing media_id / keywords.

import type { AppConfig, Campaign, TikTokCampaign } from "./types";

export class ConfigError extends Error {}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/** Validate + normalize one campaign object. Throws ConfigError on any invalid field. */
export function validateCampaign(input: unknown, index = 0): Campaign {
  const where = `campaigns[${index}]`;
  if (typeof input !== "object" || input === null) {
    throw new ConfigError(`${where} must be an object`);
  }
  const c = input as Record<string, unknown>;

  if (!isNonEmptyString(c.campaign_id)) {
    throw new ConfigError(`${where}.campaign_id is required`);
  }
  if (!isNonEmptyString(c.media_id)) {
    throw new ConfigError(`${where}.media_id is required`);
  }
  if (!Array.isArray(c.keywords) || c.keywords.length === 0 || !c.keywords.every(isNonEmptyString)) {
    throw new ConfigError(`${where}.keywords must be a non-empty array of strings`);
  }
  if (c.exclude !== undefined && (!Array.isArray(c.exclude) || !c.exclude.every(isNonEmptyString))) {
    throw new ConfigError(`${where}.exclude must be an array of strings`);
  }

  const reward = c.reward as Record<string, unknown> | undefined;
  if (
    !reward ||
    !["link", "code", "text"].includes(reward.type as string) ||
    !isNonEmptyString(reward.value)
  ) {
    throw new ConfigError(`${where}.reward must be { type: link|code|text, value: string }`);
  }

  const copy = c.copy as Record<string, unknown> | undefined;
  if (!copy || !isNonEmptyString(copy.opening) || !isNonEmptyString(copy.delivery)) {
    throw new ConfigError(`${where}.copy.opening and copy.delivery are required`);
  }

  if (c.public_reply !== undefined) {
    const pr = c.public_reply as Record<string, unknown>;
    if (typeof pr.enabled !== "boolean") {
      throw new ConfigError(`${where}.public_reply.enabled must be a boolean`);
    }
    if (pr.enabled && (!Array.isArray(pr.texts) || pr.texts.length === 0 || !pr.texts.every(isNonEmptyString))) {
      throw new ConfigError(`${where}.public_reply.texts must be a non-empty array when enabled`);
    }
  }

  if (c.refusal_fallback !== undefined) {
    const rf = c.refusal_fallback as Record<string, unknown>;
    if (typeof rf.enabled !== "boolean") {
      throw new ConfigError(`${where}.refusal_fallback.enabled must be a boolean`);
    }
    if (rf.text !== undefined && !isNonEmptyString(rf.text)) {
      throw new ConfigError(`${where}.refusal_fallback.text must be a non-empty string`);
    }
  }

  // Direct delivery sends the reward in the opening private reply, so there is no tap left to
  // gate on. Accepting both would silently drop one of them at runtime.
  if (c.deliver_in_opening && (c.check_follow || c.ask_email)) {
    throw new ConfigError(
      `${where}.deliver_in_opening cannot be combined with check_follow or ask_email (both need a tap)`,
    );
  }

  // Reflect only known fields; ignore extras so the schema can evolve.
  return {
    campaign_id: c.campaign_id,
    name: typeof c.name === "string" ? c.name : undefined,
    media_id: c.media_id,
    keywords: c.keywords as string[],
    exclude: (c.exclude as string[] | undefined) ?? [],
    public_reply: c.public_reply as Campaign["public_reply"],
    deliver_in_opening: Boolean(c.deliver_in_opening),
    refusal_fallback: c.refusal_fallback as Campaign["refusal_fallback"],
    like_comment: Boolean(c.like_comment),
    check_follow: Boolean(c.check_follow),
    verify_follow_count: Boolean(c.verify_follow_count),
    ask_email: Boolean(c.ask_email),
    ...(typeof c.since === "number" && c.since > 0 ? { since: Math.floor(c.since) } : {}),
    reward: { type: reward.type as Campaign["reward"]["type"], value: reward.value as string },
    copy: copy as unknown as Campaign["copy"],
  };
}

/** TikTok's limit for one comment reply, in characters. */
export const TIKTOK_REPLY_MAX_CHARS = 150;
/** How many reply texts one TikTok automation may hold (one is picked at random). */
export const TIKTOK_REPLY_MAX_TEXTS = 5;

/**
 * Validate + normalize one TikTok automation. Separate from validateCampaign on purpose: an
 * Instagram campaign (no `platform`) is validated exactly as before, and a TikTok one needs no
 * reward and no copy (TikTok has no direct messages), so neither is accepted nor stored.
 */
export function validateTikTokCampaign(input: unknown): TikTokCampaign {
  if (typeof input !== "object" || input === null) throw new ConfigError("campaign must be an object");
  const c = input as Record<string, unknown>;
  if (c.platform !== "tiktok") throw new ConfigError("campaign.platform must be \"tiktok\"");
  if (!isNonEmptyString(c.campaign_id)) throw new ConfigError("campaign.campaign_id is required");
  if (!isNonEmptyString(c.media_id)) throw new ConfigError("campaign.media_id (the TikTok video id) is required");
  if (!Array.isArray(c.keywords) || c.keywords.length === 0 || !c.keywords.every(isNonEmptyString)) {
    throw new ConfigError("campaign.keywords must be a non-empty array of strings");
  }
  if (c.exclude !== undefined && (!Array.isArray(c.exclude) || !c.exclude.every(isNonEmptyString))) {
    throw new ConfigError("campaign.exclude must be an array of strings");
  }
  const pr = c.public_reply as Record<string, unknown> | undefined;
  if (!pr || typeof pr !== "object" || pr.enabled !== true) {
    throw new ConfigError("campaign.public_reply must be { enabled: true, texts: [...] }");
  }
  if (!Array.isArray(pr.texts) || pr.texts.length < 1 || pr.texts.length > TIKTOK_REPLY_MAX_TEXTS) {
    throw new ConfigError(`campaign.public_reply.texts must hold 1 to ${TIKTOK_REPLY_MAX_TEXTS} texts`);
  }
  const texts: string[] = [];
  for (const t of pr.texts) {
    if (!isNonEmptyString(t)) throw new ConfigError("campaign.public_reply.texts must be non-empty strings");
    const trimmed = t.trim();
    // Characters as TikTok counts them (code points), not UTF-16 units: an emoji is one.
    if ([...trimmed].length > TIKTOK_REPLY_MAX_CHARS) {
      throw new ConfigError(`each reply text must be ${TIKTOK_REPLY_MAX_CHARS} characters or fewer`);
    }
    texts.push(trimmed);
  }
  if (c.name !== undefined && typeof c.name !== "string") throw new ConfigError("campaign.name must be a string");
  return {
    campaign_id: c.campaign_id,
    ...(typeof c.name === "string" ? { name: c.name } : {}),
    platform: "tiktok",
    media_id: c.media_id,
    keywords: c.keywords as string[],
    exclude: (c.exclude as string[] | undefined) ?? [],
    public_reply: { enabled: true, texts },
    ...(typeof c.since === "number" && c.since > 0 ? { since: Math.floor(c.since) } : {}),
  };
}

/** Validate a full config payload (Section 7). */
export function validateConfig(input: unknown): AppConfig {
  if (typeof input !== "object" || input === null) {
    throw new ConfigError("config must be an object");
  }
  const cfg = input as Record<string, unknown>;
  if (!Array.isArray(cfg.campaigns) || cfg.campaigns.length === 0) {
    throw new ConfigError("config.campaigns must be a non-empty array");
  }
  const campaigns = cfg.campaigns.map((c, i) => validateCampaign(c, i));

  // Enforce unique campaign_ids.
  const ids = new Set<string>();
  for (const c of campaigns) {
    if (ids.has(c.campaign_id)) throw new ConfigError(`duplicate campaign_id: ${c.campaign_id}`);
    ids.add(c.campaign_id);
  }

  const mode = cfg.mode === "webhook" ? "webhook" : "polling";
  const interval =
    typeof cfg.poll_interval_seconds === "number" && cfg.poll_interval_seconds > 0
      ? cfg.poll_interval_seconds
      : 90;

  return { mode, poll_interval_seconds: interval, campaigns };
}
