/**
 * SQLite persistence, on Node's built-in `node:sqlite` — no runtime dependency.
 *
 * The schema is the enforcement point for the zero-knowledge property. Read it as a contract:
 *
 *  - `key_wraps.payload` is opaque ciphertext. The server cannot decrypt it and must never try.
 *  - There is no column anywhere for a vault password, a KEK, or a master key.
 *  - `users.account_password_hash` is for *account* login only, and is a distinct secret from the
 *    vault password by policy (docs/AUTH.md §2.2).
 *
 * A migration that adds a column able to decrypt user data is a design failure, not a feature.
 */

import { DatabaseSync } from "node:sqlite";
import { createHash, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { scryptSync } from "node:crypto";

const SCHEMA = `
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
`;

export interface UserRow {
  id: string;
  email: string;
  account_password_hash: string | null;
  account_password_salt: string | null;
  totp_secret: Uint8Array | null;
  totp_last_counter: number | null;
  created_at: string;
}

export interface SessionRow {
  id: string;
  user_id: string;
  mfa_verified: number;
  access_expires: number;
  refresh_expires: number;
  refresh_family: string;
  revoked_at: string | null;
}

/** Tokens are stored hashed: a database leak must not yield usable session tokens. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

export function hashPassword(password: string, salt: string): string {
  // scrypt via node:crypto — memory-hard, no dependency. This guards *account* login only; the
  // vault password never reaches this process.
  return scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 }).toString("hex");
}

export function verifyPassword(password: string, salt: string, expected: string): boolean {
  const actual = Buffer.from(hashPassword(password, salt), "hex");
  const wanted = Buffer.from(expected, "hex");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

export class Database {
  readonly db: DatabaseSync;

  constructor(path = process.env.OBSCURA_DB ?? ":memory:") {
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL");
    this.db.exec("PRAGMA foreign_keys = ON");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  // ── Users ────────────────────────────────────────────────────────────────

  createUser(email: string, accountPassword?: string): UserRow {
    const existing = this.findUserByEmail(email);
    if (existing) return existing;

    const id = `usr_${randomUUID()}`;
    const salt = accountPassword ? randomBytes(16).toString("hex") : null;
    this.db
      .prepare(
        `INSERT INTO users (id, email, account_password_hash, account_password_salt, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        email,
        accountPassword && salt ? hashPassword(accountPassword, salt) : null,
        salt,
        new Date().toISOString(),
      );
    return this.getUser(id);
  }

  getUser(id: string): UserRow {
    const row = this.db.prepare("SELECT * FROM users WHERE id = ?").get(id) as UserRow | undefined;
    if (!row) throw new Error(`no such user: ${id}`);
    return row;
  }

  findUserByEmail(email: string): UserRow | undefined {
    return this.db.prepare("SELECT * FROM users WHERE email = ?").get(email) as UserRow | undefined;
  }

  setTotpSecret(userId: string, secret: Uint8Array, counter: number): void {
    this.db
      .prepare("UPDATE users SET totp_secret = ?, totp_last_counter = ? WHERE id = ?")
      .run(secret, counter, userId);
  }

  recordTotpCounter(userId: string, counter: number): void {
    this.db.prepare("UPDATE users SET totp_last_counter = ? WHERE id = ?").run(counter, userId);
  }

  setBackupCodes(userId: string, codes: string[]): void {
    this.db.prepare("DELETE FROM backup_codes WHERE user_id = ?").run(userId);
    const insert = this.db.prepare("INSERT INTO backup_codes (user_id, code_hash) VALUES (?, ?)");
    for (const code of codes) {
      insert.run(userId, createHash("sha256").update(code).digest("hex"));
    }
  }

  /** Single-use: a consumed backup code is marked and can never be replayed. */
  consumeBackupCode(userId: string, code: string): boolean {
    const hash = createHash("sha256").update(code.trim().toUpperCase()).digest("hex");
    const result = this.db
      .prepare("UPDATE backup_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL")
      .run(new Date().toISOString(), userId, hash);
    return result.changes > 0;
  }

  // ── WebAuthn credentials ─────────────────────────────────────────────────

  saveCredential(params: {
    id: string;
    userId: string;
    publicKey: Uint8Array;
    counter: number;
    transports?: string[];
    label?: string;
    prfCapable?: boolean;
  }): void {
    this.db
      .prepare(
        `INSERT INTO credentials (id, user_id, public_key, counter, transports, label, prf_capable, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET counter = excluded.counter`,
      )
      .run(
        params.id,
        params.userId,
        params.publicKey,
        params.counter,
        JSON.stringify(params.transports ?? []),
        params.label ?? "Passkey",
        params.prfCapable ? 1 : 0,
        new Date().toISOString(),
      );
  }

  getCredential(id: string): {
    id: string;
    user_id: string;
    public_key: Uint8Array;
    counter: number;
    prf_capable: number;
  } | undefined {
    return this.db.prepare("SELECT * FROM credentials WHERE id = ?").get(id) as never;
  }

  listCredentials(userId: string): Array<{ id: string; label: string; prf_capable: number; created_at: string }> {
    return this.db
      .prepare("SELECT id, label, prf_capable, created_at FROM credentials WHERE user_id = ?")
      .all(userId) as never;
  }

  updateCredentialCounter(id: string, counter: number): void {
    this.db.prepare("UPDATE credentials SET counter = ? WHERE id = ?").run(counter, id);
  }

  deleteCredential(userId: string, id: string): void {
    this.db.prepare("DELETE FROM credentials WHERE user_id = ? AND id = ?").run(userId, id);
  }

  // ── Challenges ───────────────────────────────────────────────────────────

  putChallenge(kind: string, challenge: string, userId: string | null, ttlMs = 300_000): string {
    const id = `chl_${randomUUID()}`;
    this.db
      .prepare("INSERT INTO challenges (id, user_id, challenge, kind, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, userId, challenge, kind, Date.now() + ttlMs);
    return id;
  }

  /** Challenges are single-use — taking one destroys it, so a replay cannot succeed. */
  takeChallenge(id: string, kind: string): { challenge: string; userId: string | null } | null {
    const row = this.db.prepare("SELECT * FROM challenges WHERE id = ? AND kind = ?").get(id, kind) as
      | { challenge: string; user_id: string | null; expires_at: number }
      | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM challenges WHERE id = ?").run(id);
    if (row.expires_at < Date.now()) return null;
    return { challenge: row.challenge, userId: row.user_id };
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  createSession(params: {
    userId: string;
    mfaVerified: boolean;
    accessTtlMs?: number;
    refreshTtlMs?: number;
    family?: string;
    deviceId?: string;
  }): { accessToken: string; refreshToken: string; sessionId: string } {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const sessionId = `ses_${randomUUID()}`;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO sessions
           (id, user_id, access_hash, refresh_hash, refresh_family, mfa_verified, device_id,
            access_expires, refresh_expires, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        params.userId,
        hashToken(accessToken),
        hashToken(refreshToken),
        params.family ?? sessionId,
        params.mfaVerified ? 1 : 0,
        params.deviceId ?? null,
        now + (params.accessTtlMs ?? 15 * 60_000),
        now + (params.refreshTtlMs ?? 30 * 24 * 60 * 60_000),
        new Date().toISOString(),
      );

    return { accessToken, refreshToken, sessionId };
  }

  findSessionByAccess(token: string): SessionRow | undefined {
    const row = this.db
      .prepare("SELECT * FROM sessions WHERE access_hash = ? AND revoked_at IS NULL")
      .get(hashToken(token)) as SessionRow | undefined;
    if (!row) return undefined;
    if (row.access_expires < Date.now()) return undefined;
    return row;
  }

  findSessionByRefresh(token: string): SessionRow | undefined {
    return this.db.prepare("SELECT * FROM sessions WHERE refresh_hash = ?").get(hashToken(token)) as
      | SessionRow
      | undefined;
  }

  markMfaVerified(sessionId: string): void {
    this.db.prepare("UPDATE sessions SET mfa_verified = 1 WHERE id = ?").run(sessionId);
  }

  revokeSession(sessionId: string): void {
    this.db.prepare("UPDATE sessions SET revoked_at = ? WHERE id = ?").run(new Date().toISOString(), sessionId);
  }

  /**
   * Revoke every session in a refresh-token family.
   *
   * This is the response to detecting a reused refresh token: reuse means either the token leaked
   * or a race occurred, and the safe reaction to an ambiguous signal is to invalidate the whole
   * chain and make the user re-authenticate.
   */
  revokeFamily(family: string): void {
    this.db
      .prepare("UPDATE sessions SET revoked_at = ? WHERE refresh_family = ? AND revoked_at IS NULL")
      .run(new Date().toISOString(), family);
  }

  // ── Key wraps (opaque) ───────────────────────────────────────────────────

  listKeyWraps(userId: string, vaultId: string): unknown[] {
    const rows = this.db
      .prepare("SELECT payload FROM key_wraps WHERE user_id = ? AND vault_id = ?")
      .all(userId, vaultId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as unknown);
  }

  putKeyWrap(userId: string, vaultId: string, wrapId: string, wrap: unknown): void {
    this.db
      .prepare(
        `INSERT INTO key_wraps (user_id, vault_id, wrap_id, payload, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(user_id, vault_id, wrap_id) DO UPDATE
           SET payload = excluded.payload, updated_at = excluded.updated_at`,
      )
      .run(userId, vaultId, wrapId, JSON.stringify(wrap), new Date().toISOString());
  }

  deleteKeyWrap(userId: string, vaultId: string, wrapId: string): void {
    this.db
      .prepare("DELETE FROM key_wraps WHERE user_id = ? AND vault_id = ? AND wrap_id = ?")
      .run(userId, vaultId, wrapId);
  }

  countKeyWraps(userId: string, vaultId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM key_wraps WHERE user_id = ? AND vault_id = ?")
      .get(userId, vaultId) as { n: number };
    return row.n;
  }

  // ── Devices ──────────────────────────────────────────────────────────────

  registerDevice(userId: string, name: string, platform?: string): string {
    const id = `dev_${randomUUID()}`;
    this.db
      .prepare("INSERT INTO devices (id, user_id, name, platform, last_seen, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, userId, name, platform ?? null, new Date().toISOString(), new Date().toISOString());
    return id;
  }

  listDevices(userId: string): Array<{ id: string; name: string; platform: string | null; last_seen: string }> {
    return this.db
      .prepare("SELECT id, name, platform, last_seen FROM devices WHERE user_id = ? ORDER BY created_at")
      .all(userId) as never;
  }

  deleteDevice(userId: string, id: string): void {
    this.db.prepare("DELETE FROM devices WHERE user_id = ? AND id = ?").run(userId, id);
  }

  // ── Handoffs ─────────────────────────────────────────────────────────────

  putHandoff(userId: string, blob: string, ttlMs = 300_000): string {
    const id = `hof_${randomUUID()}`;
    this.db
      .prepare("INSERT INTO handoffs (id, user_id, blob, expires_at) VALUES (?, ?, ?, ?)")
      .run(id, userId, blob, Date.now() + ttlMs);
    return id;
  }

  takeHandoff(userId: string, id: string): string | null {
    const row = this.db
      .prepare("SELECT * FROM handoffs WHERE id = ? AND user_id = ?")
      .get(id, userId) as { blob: string; expires_at: number } | undefined;
    if (!row) return null;
    this.db.prepare("DELETE FROM handoffs WHERE id = ?").run(id); // single fetch
    return row.expires_at < Date.now() ? null : row.blob;
  }

  // ── Rate limiting ────────────────────────────────────────────────────────

  /** Fixed-window counter. Returns false when the caller has exhausted the window. */
  hitRateLimit(bucket: string, limit: number, windowMs: number): boolean {
    const now = Date.now();
    const row = this.db.prepare("SELECT * FROM rate_limits WHERE bucket = ?").get(bucket) as
      | { count: number; reset_at: number }
      | undefined;

    if (!row || row.reset_at < now) {
      this.db
        .prepare(
          `INSERT INTO rate_limits (bucket, count, reset_at) VALUES (?, 1, ?)
           ON CONFLICT(bucket) DO UPDATE SET count = 1, reset_at = excluded.reset_at`,
        )
        .run(bucket, now + windowMs);
      return true;
    }
    if (row.count >= limit) return false;

    this.db.prepare("UPDATE rate_limits SET count = count + 1 WHERE bucket = ?").run(bucket);
    return true;
  }

  /** Clears every rate-limit bucket. Test-support only — never call this from a request path. */
  resetRateLimits(): void {
    this.db.exec("DELETE FROM rate_limits");
  }

  // ── audit log ───────────────────────────────────────────────────────────────

  /**
   * Record a security-relevant event.
   *
   * `clientIp` is coarsened before storage — a /24 for IPv4, a /48 for IPv6. That is the resolution
   * at which "someone signed in from another country" is answerable, and finer resolution would
   * make this table a location history of every user, which is not a thing this project should
   * hold.
   */
  recordAudit(
    userId: string | null,
    event: string,
    outcome: "success" | "failure",
    clientIp?: string,
  ): void {
    this.db
      .prepare(
        "INSERT INTO audit_log (id, user_id, event, outcome, client_hint) VALUES (?, ?, ?, ?, ?)",
      )
      .run(`aud_${randomUUID()}`, userId, event, outcome, coarsenIp(clientIp));
  }

  listAudit(userId: string, limit = 100): Array<{
    event: string;
    outcome: string;
    client_hint: string | null;
    created_at: string;
  }> {
    return this.db
      .prepare(
        "SELECT event, outcome, client_hint, created_at FROM audit_log WHERE user_id = ? " +
          "ORDER BY created_at DESC, rowid DESC LIMIT ?",
      )
      .all(userId, limit) as Array<{
      event: string;
      outcome: string;
      client_hint: string | null;
      created_at: string;
    }>;
  }

  // ── account lifecycle ───────────────────────────────────────────────────────

  /**
   * Everything this server holds about one user.
   *
   * Worth reading as documentation of the threat model: the key wraps are here, but they are opaque
   * blobs that need the user's password to be worth anything. There is no file content, no
   * filename, and no vault structure, because the server never receives any.
   */
  exportUser(userId: string): Record<string, unknown> {
    const user = this.db
      .prepare("SELECT id, email, created_at, totp_secret IS NOT NULL AS has_totp FROM users WHERE id = ?")
      .get(userId);
    return {
      exportedAt: new Date().toISOString(),
      note:
        "Key wraps below are encrypted blobs. This server cannot decrypt them and holds no file " +
        "contents, filenames, or folder structure.",
      account: user ?? null,
      credentials: this.db
        .prepare("SELECT id, label, prf_capable, created_at FROM credentials WHERE user_id = ?")
        .all(userId),
      devices: this.db
        .prepare("SELECT id, name, platform, last_seen FROM devices WHERE user_id = ?")
        .all(userId),
      keyWraps: this.db
        .prepare("SELECT vault_id, wrap_id, payload, updated_at FROM key_wraps WHERE user_id = ?")
        .all(userId),
      auditLog: this.listAudit(userId, 1000),
    };
  }

  /**
   * Delete an account and everything attached to it.
   *
   * Every child table declares `ON DELETE CASCADE`, and `PRAGMA foreign_keys = ON` is set in the
   * constructor, so this is one statement rather than a list someone has to remember to extend.
   * The vault itself is untouched — it lives in the user's own Drive, and deleting an Obscura
   * account must not reach into their storage. The consequence, which the UI has to state, is that
   * their files remain exactly where they are and remain encrypted.
   */
  deleteUser(userId: string): void {
    this.db.prepare("DELETE FROM users WHERE id = ?").run(userId);
  }

  /** Housekeeping for expired rows. Call periodically. */
  vacuumExpired(): void {
    const now = Date.now();
    this.db.prepare("DELETE FROM challenges WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM handoffs WHERE expires_at < ?").run(now);
    this.db.prepare("DELETE FROM rate_limits WHERE reset_at < ?").run(now);
    this.db
      .prepare("DELETE FROM sessions WHERE refresh_expires < ?")
      .run(now);
    // Audit entries are the user's own record; keep a year, which covers "was this me last
    // Christmas" without accumulating forever.
    this.db
      .prepare("DELETE FROM audit_log WHERE created_at < datetime('now', '-365 days')")
      .run();
  }

  /** True when the database is reachable and the schema is present. Backs the readiness probe. */
  healthy(): boolean {
    try {
      this.db.prepare("SELECT 1 FROM users LIMIT 1").get();
      return true;
    } catch {
      return false;
    }
  }
}

/** Reduce an address to a /24 (IPv4) or /48 (IPv6). See `recordAudit`. */
function coarsenIp(ip?: string): string | null {
  if (!ip) return null;
  if (ip.includes(":")) {
    const groups = ip.split(":").filter(Boolean);
    return groups.length >= 3 ? `${groups.slice(0, 3).join(":")}::/48` : null;
  }
  const octets = ip.split(".");
  return octets.length === 4 ? `${octets.slice(0, 3).join(".")}.0/24` : null;
}
