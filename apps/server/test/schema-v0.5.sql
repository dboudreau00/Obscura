CREATE TABLE IF NOT EXISTS users (
  id                     TEXT PRIMARY KEY,
  email                  TEXT NOT NULL UNIQUE,
  account_password_hash  TEXT,
  account_password_salt  TEXT,
  totp_secret            BLOB,
  totp_last_counter      INTEGER,
  created_at             TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS backup_codes (
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  used_at   TEXT,
  PRIMARY KEY (user_id, code_hash)
);

CREATE TABLE IF NOT EXISTS credentials (
  id            TEXT PRIMARY KEY,
  user_id       TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  public_key    BLOB NOT NULL,
  counter       INTEGER NOT NULL DEFAULT 0,
  transports    TEXT,
  label         TEXT,
  /* Whether this credential supports the PRF extension, i.e. can unlock a vault as well as log in. */
  prf_capable   INTEGER NOT NULL DEFAULT 0,
  created_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS challenges (
  id         TEXT PRIMARY KEY,
  user_id    TEXT,
  challenge  TEXT NOT NULL,
  kind       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id              TEXT PRIMARY KEY,
  user_id         TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  access_hash     TEXT NOT NULL,
  refresh_hash    TEXT NOT NULL,
  refresh_family  TEXT NOT NULL,
  mfa_verified    INTEGER NOT NULL DEFAULT 0,
  device_id       TEXT,
  access_expires  INTEGER NOT NULL,
  refresh_expires INTEGER NOT NULL,
  revoked_at      TEXT,
  created_at      TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_access ON sessions(access_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_refresh ON sessions(refresh_hash);

/* Opaque wrapped master keys. The server stores and serves these; it cannot open them. */
CREATE TABLE IF NOT EXISTS key_wraps (
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  vault_id   TEXT NOT NULL,
  wrap_id    TEXT NOT NULL,
  payload    TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (user_id, vault_id, wrap_id)
);

CREATE TABLE IF NOT EXISTS devices (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name       TEXT NOT NULL,
  platform   TEXT,
  last_seen  TEXT,
  created_at TEXT NOT NULL
);

/* End-to-end encrypted key handoff between the user's own devices. Single fetch, short TTL. */
CREATE TABLE IF NOT EXISTS handoffs (
  id         TEXT PRIMARY KEY,
  user_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  blob       TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket     TEXT PRIMARY KEY,
  count      INTEGER NOT NULL,
  reset_at   INTEGER NOT NULL
);

-- Security-relevant events, for the user to read.
--
-- Deliberately narrow: an event name, an outcome, and a coarse client hint. No request bodies, no
-- headers, no key wrap contents. The point is to let someone answer "did anyone else get into my
-- account", which needs sign-in attempts and credential changes and nothing more. Anything richer
-- would rebuild, in the clear, the metadata the whole design avoids collecting.
CREATE TABLE IF NOT EXISTS audit_log (
  id         TEXT PRIMARY KEY,
  user_id    TEXT REFERENCES users(id) ON DELETE CASCADE,
  event      TEXT NOT NULL,
  outcome    TEXT NOT NULL,
  -- Truncated to a /24 (or /48 for v6) before storing: enough to spot "this was another country",
  -- not enough to be a movement log.
  client_hint TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS audit_log_user ON audit_log(user_id, created_at DESC);
