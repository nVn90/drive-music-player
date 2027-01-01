-- Ownify Unified Personal Music Ecosystem — PostgreSQL Schema (Migration 001)
--
-- Core invariant: Ownify stores identity, device presence, encrypted provider
-- credentials, music metadata, and sync state — NEVER original audio bytes.

CREATE TABLE IF NOT EXISTS users (
  id             TEXT PRIMARY KEY,
  email          TEXT NOT NULL UNIQUE,
  display_name   TEXT NOT NULL,
  password_hash  TEXT NOT NULL, -- scrypt$<salt>$<derived_hex>
  preferences    JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS devices (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  platform       TEXT NOT NULL DEFAULT 'unknown',
  kind           TEXT NOT NULL CHECK (kind IN ('web', 'mobile-pwa', 'desktop-agent')),
  token_hash     TEXT NOT NULL UNIQUE, -- SHA-256 hash of device bearer token
  capabilities   JSONB NOT NULL DEFAULT '[]'::jsonb,
  status         TEXT NOT NULL CHECK (status IN ('online', 'offline', 'revoked')),
  last_seen_at   BIGINT NOT NULL,
  created_at     BIGINT NOT NULL,
  revoked_at     BIGINT
);
CREATE INDEX IF NOT EXISTS idx_devices_user ON devices(user_id);

CREATE TABLE IF NOT EXISTS device_sessions (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  device_id      TEXT REFERENCES devices(id) ON DELETE CASCADE,
  token_hash     TEXT NOT NULL UNIQUE,
  created_at     BIGINT NOT NULL,
  expires_at     BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_device_sessions_user ON device_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_device_sessions_expiry ON device_sessions(expires_at);

CREATE TABLE IF NOT EXISTS storage_connections (
  id                    TEXT PRIMARY KEY,
  user_id               TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider              TEXT NOT NULL,
  account_email         TEXT,
  account_name          TEXT,
  scope                 TEXT,
  encrypted_credential  JSONB, -- AES-256-GCM envelope { alg, iv, tag, ciphertext }
  status                TEXT NOT NULL CHECK (status IN ('connected', 'reconnecting', 'revoked', 'error')),
  last_synced_at        BIGINT,
  created_at            BIGINT NOT NULL,
  updated_at            BIGINT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_storage_conn_user_provider_email
  ON storage_connections(user_id, provider, COALESCE(account_email, ''));

CREATE TABLE IF NOT EXISTS music_sources (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL,
  label             TEXT NOT NULL,
  connection_id     TEXT REFERENCES storage_connections(id) ON DELETE SET NULL,
  device_id         TEXT REFERENCES devices(id) ON DELETE SET NULL,
  root_ref          TEXT,
  legacy_source_id  TEXT,
  availability      TEXT NOT NULL CHECK (availability IN ('available', 'remote', 'unavailable', 'syncing', 'reconnecting')),
  track_count       INTEGER NOT NULL DEFAULT 0,
  last_synced_at    BIGINT,
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT
);
CREATE INDEX IF NOT EXISTS idx_music_sources_user ON music_sources(user_id) WHERE deleted_at IS NULL;

-- Canonical track entity, deliberately decoupled from physical storage location.
CREATE TABLE IF NOT EXISTS tracks (
  id             TEXT PRIMARY KEY,
  user_id        TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title          TEXT NOT NULL,
  artist         TEXT,
  album          TEXT,
  artwork_ref    TEXT,
  duration       DOUBLE PRECISION,
  format         TEXT,
  track_number   INTEGER,
  fingerprint    TEXT,
  soft_key       TEXT, -- artist|title|duration_bucket (never raw filename alone)
  created_at     BIGINT NOT NULL,
  updated_at     BIGINT NOT NULL,
  deleted_at     BIGINT
);
CREATE INDEX IF NOT EXISTS idx_tracks_user_updated ON tracks(user_id, updated_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tracks_fingerprint ON tracks(user_id, fingerprint) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_tracks_soft_key ON tracks(user_id, soft_key) WHERE soft_key IS NOT NULL AND deleted_at IS NULL;

-- One track may have multiple physical source references across providers/devices.
CREATE TABLE IF NOT EXISTS source_file_refs (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id          TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  source_id         TEXT NOT NULL REFERENCES music_sources(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL,
  external_file_id  TEXT NOT NULL,
  source_device_id  TEXT REFERENCES devices(id) ON DELETE SET NULL,
  file_name         TEXT NOT NULL,
  folder_path       TEXT,
  size_bytes        BIGINT NOT NULL DEFAULT 0,
  mime_type         TEXT NOT NULL,
  last_modified     BIGINT,
  resource_key      TEXT,
  availability      TEXT NOT NULL CHECK (availability IN ('available', 'remote', 'unavailable', 'syncing', 'reconnecting')),
  created_at        BIGINT NOT NULL,
  updated_at        BIGINT NOT NULL,
  deleted_at        BIGINT,
  UNIQUE (source_id, external_file_id)
);
CREATE INDEX IF NOT EXISTS idx_source_refs_track ON source_file_refs(track_id) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_source_refs_device ON source_file_refs(source_device_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS playlists (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  created_at  BIGINT NOT NULL,
  updated_at  BIGINT NOT NULL,
  deleted_at  BIGINT
);
CREATE INDEX IF NOT EXISTS idx_playlists_user ON playlists(user_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS playlist_tracks (
  playlist_id  TEXT NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
  track_id     TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  position     INTEGER NOT NULL,
  added_at     BIGINT NOT NULL,
  PRIMARY KEY (playlist_id, track_id)
);

CREATE TABLE IF NOT EXISTS favourites (
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id    TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  updated_at  BIGINT NOT NULL,
  deleted_at  BIGINT,
  PRIMARY KEY (user_id, track_id)
);

CREATE TABLE IF NOT EXISTS playback_history (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id          TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  source_ref_id     TEXT REFERENCES source_file_refs(id) ON DELETE SET NULL,
  device_id         TEXT REFERENCES devices(id) ON DELETE SET NULL,
  played_at         BIGINT NOT NULL,
  position_seconds  DOUBLE PRECISION
);
CREATE INDEX IF NOT EXISTS idx_playback_history_user_time ON playback_history(user_id, played_at DESC);

CREATE TABLE IF NOT EXISTS playback_sessions (
  id                TEXT PRIMARY KEY,
  user_id           TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  track_id          TEXT NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
  source_ref_id     TEXT NOT NULL REFERENCES source_file_refs(id) ON DELETE CASCADE,
  provider          TEXT NOT NULL,
  target_device_id  TEXT REFERENCES devices(id) ON DELETE SET NULL,
  transport         TEXT NOT NULL CHECK (transport IN ('local-direct', 'http-range', 'webrtc')),
  token_hash        TEXT NOT NULL,
  created_at        BIGINT NOT NULL,
  expires_at        BIGINT NOT NULL,
  revoked_at        BIGINT
);
CREATE INDEX IF NOT EXISTS idx_playback_sessions_expiry ON playback_sessions(expires_at);

CREATE TABLE IF NOT EXISTS sync_state (
  id          TEXT PRIMARY KEY,
  user_id     TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  revision    BIGINT NOT NULL,
  entity      TEXT NOT NULL CHECK (entity IN ('track', 'source', 'playlist', 'favourite', 'history', 'preferences', 'device')),
  entity_id   TEXT NOT NULL,
  operation   TEXT NOT NULL CHECK (operation IN ('upsert', 'delete')),
  updated_at  BIGINT NOT NULL,
  UNIQUE (user_id, revision)
);
CREATE INDEX IF NOT EXISTS idx_sync_state_user_rev ON sync_state(user_id, revision);
