-- 0008: TikTok. A comment on a chosen TikTok video that has the keyword gets ONE public reply.
--
-- Additive only: six new tables and their indexes. No existing table, column or row changes, so
-- the Instagram side (its tenants row, status machine, campaigns, people and events) reads and
-- writes exactly what it did before. Every table leads with tenant_id, as in 0005, and is reached
-- only through TikTokDb (src/tenant/tiktokDb.ts), which binds tenant_id on every statement.
--
-- Per-exchange rows (tiktok_comments, tiktok_people, tiktok_events) expire after 90 days with the
-- Instagram ones (src/tenant/retention.ts). A PKCE row lives 15 minutes and is deleted on use; the
-- daily job removes the ones nobody used.

-- One TikTok account per tenant (primary key) and one tenant per TikTok account (unique).
-- `tiktok_user_id` is the lower-cased username: TikTok's answers carry no other account id. The
-- avatar URL is signed and short-lived, so it is read live and never stored.
-- `status` is TikTok's own: the Instagram `tenants.status` never changes because of TikTok.
CREATE TABLE IF NOT EXISTS tiktok_accounts (
  tenant_id            TEXT PRIMARY KEY,
  tiktok_user_id       TEXT NOT NULL UNIQUE,
  username             TEXT,
  display_name         TEXT,
  is_business_account  INTEGER,                -- 1, 0, or NULL when TikTok did not say
  access_token_enc     TEXT NOT NULL,          -- AES-256-GCM, src/tenant/crypto.ts
  refresh_token_enc    TEXT NOT NULL,          -- AES-256-GCM, src/tenant/crypto.ts
  access_expires_at    INTEGER NOT NULL,       -- unix seconds (TikTok: 1 day)
  refresh_expires_at   INTEGER NOT NULL,       -- unix seconds (TikTok: 1 year)
  scope                TEXT,
  status               TEXT NOT NULL DEFAULT 'active'
                         CHECK (status IN ('active','needs_reconnect','paused_credit')),
  paused_reason        TEXT,
  token_refreshed_at   INTEGER,
  connected_at         INTEGER NOT NULL,
  updated_at           INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tiktok_accounts_status ON tiktok_accounts (status, tenant_id);

-- The PKCE verifier of a sign-in in progress, bound to (tenant, state). The state itself is not
-- stored, only its SHA-256.
CREATE TABLE IF NOT EXISTS tiktok_oauth_states (
  tenant_id     TEXT NOT NULL,
  state_hash    TEXT NOT NULL,
  verifier_enc  TEXT NOT NULL,                 -- AES-256-GCM, src/tenant/crypto.ts
  redirect_uri  TEXT NOT NULL,
  created_at    INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, state_hash)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_oauth_states_expires ON tiktok_oauth_states (expires_at);

-- TikTok automations. A separate table, so no Instagram query can ever read one.
CREATE TABLE IF NOT EXISTS tiktok_campaigns (
  tenant_id    TEXT NOT NULL,
  campaign_id  TEXT NOT NULL,
  video_id     TEXT NOT NULL,
  config_json  TEXT NOT NULL,
  active       INTEGER NOT NULL DEFAULT 1,
  archived_at  INTEGER,
  created_at   INTEGER NOT NULL,
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_campaigns_active ON tiktok_campaigns (tenant_id, active, archived_at);

-- Comments already handled: never handled twice.
CREATE TABLE IF NOT EXISTS tiktok_comments (
  tenant_id     TEXT NOT NULL,
  comment_id    TEXT NOT NULL,
  video_id      TEXT NOT NULL,
  commenter_id  TEXT,
  campaign_id   TEXT NOT NULL,                 -- '-' when no automation matched
  outcome       TEXT NOT NULL,                 -- no_match | replied | already_answered | unclear | refused
  created_at    INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, comment_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_comments_created ON tiktok_comments (created_at);

-- The people an automation answered: one reply per person per automation, and the People list.
CREATE TABLE IF NOT EXISTS tiktok_people (
  tenant_id     TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  commenter_id  TEXT NOT NULL,
  username      TEXT,
  comment_id    TEXT NOT NULL,                 -- the comment that was answered
  reply_id      TEXT,                          -- TikTok's id for the reply, when it gave one
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  PRIMARY KEY (tenant_id, campaign_id, commenter_id)
);
CREATE INDEX IF NOT EXISTS idx_tiktok_people_recent ON tiktok_people (tenant_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_tiktok_people_updated ON tiktok_people (updated_at);

-- Dashboard events: comment_matched, reply_posted, reply_unclear (sent, answer lost).
CREATE TABLE IF NOT EXISTS tiktok_events (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant_id     TEXT NOT NULL,
  campaign_id   TEXT NOT NULL,
  commenter_id  TEXT,
  type          TEXT NOT NULL,
  created_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_tiktok_events_campaign ON tiktok_events (tenant_id, campaign_id, type, created_at);
CREATE INDEX IF NOT EXISTS idx_tiktok_events_type_time ON tiktok_events (tenant_id, type, created_at);
CREATE INDEX IF NOT EXISTS idx_tiktok_events_created ON tiktok_events (created_at);
