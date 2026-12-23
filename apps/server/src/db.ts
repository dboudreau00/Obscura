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
import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { chmodSync } from "node:fs";
import { promisify } from "node:util";

import { coarseAddress } from "./http.ts";
import { SecretBox } from "./secrets.ts";

/**
 * The schema of version 0.5, frozen. A database starts from this and then goes through MIGRATIONS, whether
 * it is new or five versions old, so there is one way for a table to look and not two. Do not edit it.
 */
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

/**
 * Changes to the schema since then, in order. Entry n takes a database from version n to n + 1.
 *
 * Append only. A released entry has been run on databases out there and will not be run on them again.
 */
const MIGRATIONS: ReadonlyArray<{ sql: string; outsideTransaction?: boolean }> = [
  // What it takes to recognise your own sessions in a list. `created_at` is when the tokens were last renewed.
  {
    sql: `ALTER TABLE sessions ADD COLUMN signed_in_at TEXT;
          ALTER TABLE sessions ADD COLUMN client_hint TEXT;
          ALTER TABLE sessions ADD COLUMN agent TEXT;`,
  },
  // Earlier versions left deleted accounts and wraps in the unused pages of the file. This rewrites it once;
  // `secure_delete` keeps it clean from here on. SQLite refuses to do it inside a transaction.
  { sql: "VACUUM; PRAGMA wal_checkpoint(TRUNCATE)", outsideTransaction: true },
];

/** Bring a database up to the current version, one step at a time, each of them whole or not at all. */
export function migrate(db: DatabaseSync, steps = MIGRATIONS): void {
  const version = () => (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
  if (version() > steps.length) {
    throw new Error(
      `This database was written by a newer version of Obscura (schema ${version()}, this version knows ${steps.length}). ` +
        "Update the server, or go back to the backup from before the update.",
    );
  }
  while (version() < steps.length) {
    const at = version();
    const step = steps[at] as (typeof steps)[number];
    if (step.outsideTransaction) {
      db.exec(step.sql);
      db.exec(`PRAGMA user_version = ${at + 1}`);
      continue;
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      // Looked at again now that nobody else can change it: two servers may have been started at once.
      if (version() === at) {
        db.exec(step.sql);
        db.exec(`PRAGMA user_version = ${at + 1}`);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }
}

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
  created_at: string;
  /** Null in a session from before 0.6, which has never been renewed since. */
  signed_in_at: string | null;
}

/** Tokens are stored hashed: a database leak must not yield usable session tokens. */
export function hashToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

const scryptAsync = promisify<string, string, number, { N: number; r: number; p: number }, Buffer>(scrypt);

export async function hashPassword(password: string, salt: string): Promise<string> {
  // scrypt via node:crypto — memory-hard, no dependency. This guards *account* login only; the
  // vault password never reaches this process. Off the main thread, because it takes tens of milliseconds
  // and there is one thread: forty sign-ins at once used to hold up everything else for seconds.
  return (await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1 })).toString("hex");
}

export async function verifyPassword(password: string, salt: string, expected: string): Promise<boolean> {
  const actual = Buffer.from(await hashPassword(password, salt), "hex");
  const wanted = Buffer.from(expected, "hex");
  return actual.length === wanted.length && timingSafeEqual(actual, wanted);
}

/**
 * How long a statement waits for a lock that another process holds, such as somebody's `sqlite3` shell.
 *
 * SQLite runs on the only thread there is, so everything else waits as well, health checks included. Their
 * timeout is three seconds; this has to stay well below that.
 */
const BUSY_TIMEOUT_MS = 1000;

/** Hash of a code as it is printed. Anything else would void the codes that people have on paper. */
function hashBackupCode(printed: string): string {
  return createHash("sha256").update(printed).digest("hex");
}

/**
 * Bring a typed backup code into the form it was printed in.
 *
 * Case, spaces and dashes are not worth refusing someone over. Codes from before 0.6 are ten hex digits in
 * two groups; the current ones are sixteen characters in four, without the letters that look like digits.
 */
export function normaliseBackupCode(typed: string): string {
  const bare = typed.toUpperCase().replace(/[^0-9A-Z]/g, "");
  if (bare.length === 10) return `${bare.slice(0, 5)}-${bare.slice(5)}`;
  const clear = bare.replace(/O/g, "0").replace(/[IL]/g, "1");
  return (clear.match(/.{1,4}/g) ?? []).join("-");
}

export interface SessionInfo {
  id: string;
  /** When the person signed in, as opposed to when the token was last renewed. */
  signedInAt: string;
  lastUsedAt: string;
  clientHint: string | null;
  agent: string | null;
  current: boolean;
}

export class Database {
  readonly db: DatabaseSync;
  readonly #secrets: SecretBox;

  constructor(path = process.env.OBSCURA_DB ?? ":memory:", secretKey: string | null = null) {
    this.#secrets = new SecretBox(secretKey);
    this.db = new DatabaseSync(path, { timeout: BUSY_TIMEOUT_MS });
    try {
      this.db.exec("PRAGMA journal_mode = WAL");
      this.db.exec("PRAGMA foreign_keys = ON");
      // Deleted means overwritten, not "available for reuse". Somebody who deletes their account is told that
      // it is gone.
      this.db.exec("PRAGMA secure_delete = ON");
      this.db.exec(SCHEMA);
      migrate(this.db);
      this.#sealSecrets();
    } catch (error) {
      this.db.close();
      throw error;
    }
    if (path !== ":memory:") restrictToOwner(path);
  }

  /**
   * Seal two-factor secrets that are not sealed yet, and make sure that the sealed ones can be opened.
   *
   * At start-up rather than on first use: with a missing or wrong key nobody who uses two-factor could sign
   * in, and that should stop a deployment, not surprise its users.
   */
  #sealSecrets(): void {
    const rows = this.db.prepare("SELECT id, totp_secret FROM users WHERE totp_secret IS NOT NULL").all() as Array<{
      id: string;
      totp_secret: Uint8Array;
    }>;
    for (const { id, totp_secret: stored } of rows) {
      if (SecretBox.isSealed(stored)) {
        try {
          this.#secrets.open(stored, id);
        } catch {
          throw new Error(
            this.#secrets.canSeal
              ? "OBSCURA_SECRET_KEY is not the key that sealed the two-factor secrets in this database."
              : "The two-factor secrets in this database are sealed, and OBSCURA_SECRET_KEY is not set.",
          );
        }
      } else if (this.#secrets.canSeal) {
        this.db.prepare("UPDATE users SET totp_secret = ? WHERE id = ?").run(this.#secrets.seal(stored, id), id);
      }
    }
  }

  /** Write what was deleted out of the `-wal` file too, where it would otherwise stay until the next checkpoint. */
  private purge(): void {
    try {
      this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    } catch {
      // Somebody else is using the database. What was asked for is done, and the next checkpoint does this.
    }
  }

  close(): void {
    this.db.close();
  }

  // ── Users ────────────────────────────────────────────────────────────────

  /**
   * Create an account, or null when the address is taken.
   *
   * An account without a password is not in anybody's way: earlier versions could create one, and since a
   * passkey can only be added while signed in, nobody has ever been able to use it.
   */
  async createUser(email: string, accountPassword: string): Promise<UserRow | null> {
    const salt = randomBytes(16).toString("hex");
    const hash = await hashPassword(accountPassword, salt);
    const existing = this.findUserByEmail(email);
    if (existing) {
      if (existing.account_password_hash || this.listCredentials(existing.id).length > 0) return null;
      this.#storePassword(existing.id, hash, salt);
      return this.getUser(existing.id);
    }
    const id = `usr_${randomUUID()}`;
    this.db
      .prepare(
        `INSERT INTO users (id, email, account_password_hash, account_password_salt, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(id, email, hash, salt, new Date().toISOString());
    return this.getUser(id);
  }

  async setPassword(userId: string, accountPassword: string): Promise<void> {
    const salt = randomBytes(16).toString("hex");
    this.#storePassword(userId, await hashPassword(accountPassword, salt), salt);
  }

  #storePassword(userId: string, hash: string, salt: string): void {
    this.db
      .prepare("UPDATE users SET account_password_hash = ?, account_password_salt = ? WHERE id = ?")
      .run(hash, salt, userId);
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
      .run(this.#secrets.seal(secret, userId), counter, userId);
  }

  /** The secret in a form that codes can be checked against, or null when two-factor is off. */
  totpSecretOf(user: UserRow): Buffer | null {
    return user.totp_secret ? this.#secrets.open(user.totp_secret, user.id) : null;
  }

  clearTotp(userId: string): void {
    this.db.prepare("UPDATE users SET totp_secret = NULL, totp_last_counter = NULL WHERE id = ?").run(userId);
    this.db.prepare("DELETE FROM backup_codes WHERE user_id = ?").run(userId);
    this.purge();
  }

  recordTotpCounter(userId: string, counter: number): void {
    this.db.prepare("UPDATE users SET totp_last_counter = ? WHERE id = ?").run(counter, userId);
  }

  setBackupCodes(userId: string, codes: string[]): void {
    this.db.prepare("DELETE FROM backup_codes WHERE user_id = ?").run(userId);
    const insert = this.db.prepare("INSERT INTO backup_codes (user_id, code_hash) VALUES (?, ?)");
    for (const code of codes) insert.run(userId, hashBackupCode(code));
  }

  /** Single-use: a consumed backup code is marked and can never be replayed. */
  consumeBackupCode(userId: string, typed: string): boolean {
    const result = this.db
      .prepare("UPDATE backup_codes SET used_at = ? WHERE user_id = ? AND code_hash = ? AND used_at IS NULL")
      .run(new Date().toISOString(), userId, hashBackupCode(normaliseBackupCode(typed)));
    return result.changes > 0;
  }

  countBackupCodes(userId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS n FROM backup_codes WHERE user_id = ? AND used_at IS NULL")
      .get(userId) as { n: number };
    return row.n;
  }

  // ── WebAuthn credentials ─────────────────────────────────────────────────

  /**
   * Store a new passkey. False when its id is known already, to this account or another one.
   *
   * It used to update the counter of the existing row instead, which let anybody who knew the id of somebody
   * else's passkey make it useless.
   */
  saveCredential(params: {
    id: string;
    userId: string;
    publicKey: Uint8Array;
    counter: number;
    transports?: string[];
    label?: string;
    prfCapable?: boolean;
  }): boolean {
    const result = this.db
      .prepare(
        `INSERT INTO credentials (id, user_id, public_key, counter, transports, label, prf_capable, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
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
    return result.changes > 0;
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
    const pending = this.peekChallenge(id, kind);
    this.db.prepare("DELETE FROM challenges WHERE id = ? AND kind = ?").run(id, kind);
    return pending;
  }

  /** Look at a challenge without using it up, for a step where a typo should not mean starting over. */
  peekChallenge(id: string, kind: string): { challenge: string; userId: string | null } | null {
    const row = this.db.prepare("SELECT * FROM challenges WHERE id = ? AND kind = ?").get(id, kind) as
      | { challenge: string; user_id: string | null; expires_at: number }
      | undefined;
    return row && row.expires_at >= Date.now() ? { challenge: row.challenge, userId: row.user_id } : null;
  }

  // ── Sessions ─────────────────────────────────────────────────────────────

  createSession(params: {
    userId: string;
    mfaVerified: boolean;
    accessTtlMs?: number;
    refreshTtlMs?: number;
    /** The session that this one continues, when the tokens are only being renewed. */
    continues?: SessionRow;
    deviceId?: string;
    clientIp?: string;
    agent?: string | null;
  }): { accessToken: string; refreshToken: string; sessionId: string } {
    const accessToken = randomBytes(32).toString("base64url");
    const refreshToken = randomBytes(32).toString("base64url");
    const sessionId = `ses_${randomUUID()}`;
    const now = Date.now();

    this.db
      .prepare(
        `INSERT INTO sessions
           (id, user_id, access_hash, refresh_hash, refresh_family, mfa_verified, device_id,
            access_expires, refresh_expires, created_at, signed_in_at, client_hint, agent)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        sessionId,
        params.userId,
        hashToken(accessToken),
        hashToken(refreshToken),
        params.continues?.refresh_family ?? sessionId,
        params.mfaVerified ? 1 : 0,
        params.deviceId ?? null,
        now + (params.accessTtlMs ?? 15 * 60_000),
        now + (params.refreshTtlMs ?? 30 * 24 * 60 * 60_000),
        new Date(now).toISOString(),
        params.continues ? (params.continues.signed_in_at ?? params.continues.created_at) : new Date(now).toISOString(),
        coarseAddress(params.clientIp),
        params.agent ?? null,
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

  /** Everywhere this account is signed in. A session that was renewed ten times is still one. */
  listSessions(userId: string, currentSessionId?: string): SessionInfo[] {
    const rows = this.db
      .prepare(
        `SELECT id, created_at, COALESCE(signed_in_at, created_at) AS signed_in_at, client_hint, agent
           FROM sessions
          WHERE user_id = ? AND revoked_at IS NULL AND refresh_expires >= ?
          ORDER BY created_at DESC, rowid DESC`,
      )
      .all(userId, Date.now()) as Array<Record<"id" | "created_at" | "signed_in_at", string> & Record<"client_hint" | "agent", string | null>>;
    return rows.map((row) => ({
      id: row.id,
      signedInAt: row.signed_in_at,
      lastUsedAt: row.created_at,
      clientHint: row.client_hint,
      agent: row.agent,
      current: row.id === currentSessionId,
    }));
  }

  /**
   * End one session of this account. False when there is none with that id.
   *
   * Deleted, not marked as revoked. A revoked refresh token that comes back is the sign of a stolen one, and
   * the browser that was signed out here will send its token once more without anything having been stolen.
   */
  endSession(userId: string, sessionId: string): boolean {
    const result = this.db
      .prepare(
        `DELETE FROM sessions WHERE user_id = ? AND refresh_family =
           (SELECT refresh_family FROM sessions WHERE id = ? AND user_id = ?)`,
      )
      .run(userId, sessionId, userId);
    return result.changes > 0;
  }

  /** End every other session of this account. Answers how many sign-ins that were. */
  endOtherSessions(userId: string, currentSessionId: string): number {
    const others = this.listSessions(userId, currentSessionId).filter((session) => !session.current).length;
    this.db
      .prepare(
        `DELETE FROM sessions WHERE user_id = ? AND refresh_family IS NOT
           (SELECT refresh_family FROM sessions WHERE id = ?)`,
      )
      .run(userId, currentSessionId);
    return others;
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
      .prepare("SELECT payload FROM key_wraps WHERE user_id = ? AND vault_id = ? ORDER BY rowid")
      .all(userId, vaultId) as Array<{ payload: string }>;
    return rows.map((row) => JSON.parse(row.payload) as unknown);
  }

  /** Every vault with a copy here, by id. There is nothing else about them to show. */
  listVaults(userId: string): Array<{ vaultId: string; keyWraps: number; updatedAt: string }> {
    const rows = this.db
      .prepare(
        `SELECT vault_id, COUNT(*) AS n, MAX(updated_at) AS updated_at FROM key_wraps
          WHERE user_id = ? GROUP BY vault_id ORDER BY updated_at DESC`,
      )
      .all(userId) as Array<{ vault_id: string; n: number; updated_at: string }>;
    return rows.map((row) => ({ vaultId: row.vault_id, keyWraps: row.n, updatedAt: row.updated_at }));
  }

  /**
   * Replace all wraps of a vault at once. What was revoked in the vault is gone here in the same moment: a
   * copy that kept an old password would undo the change it was made for.
   */
  replaceKeyWraps(userId: string, vaultId: string, wraps: Array<{ id: string }>): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM key_wraps WHERE user_id = ? AND vault_id = ?").run(userId, vaultId);
      for (const wrap of wraps) this.putKeyWrap(userId, vaultId, wrap.id, wrap);
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.purge();
  }

  /** Remove the copy of a vault's wraps. The vault itself is somewhere else and does not notice. */
  forgetVault(userId: string, vaultId: string): boolean {
    const result = this.db.prepare("DELETE FROM key_wraps WHERE user_id = ? AND vault_id = ?").run(userId, vaultId);
    this.purge();
    return result.changes > 0;
  }

  countAllKeyWraps(userId: string): number {
    return (this.db.prepare("SELECT COUNT(*) AS n FROM key_wraps WHERE user_id = ?").get(userId) as { n: number }).n;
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

  deleteKeyWrap(userId: string, vaultId: string, wrapId: string): boolean {
    const result = this.db
      .prepare("DELETE FROM key_wraps WHERE user_id = ? AND vault_id = ? AND wrap_id = ?")
      .run(userId, vaultId, wrapId);
    this.purge();
    return result.changes > 0;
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

  /**
   * Count one attempt in a fixed window. Answers how many milliseconds to wait, or 0 when there is room.
   *
   * The attempt is counted before anybody knows how it turns out, and given back by {@link forgiveAttempt} if
   * it was a good one. Counting only failures sounds the same and is not: a hundred guesses sent at once
   * would all be let through before the first of them had failed.
   */
  countAttempt(bucket: string, limit: number, windowMs: number): number {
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
      return 0;
    }
    if (row.count >= limit) return Math.max(1, row.reset_at - now);

    this.db.prepare("UPDATE rate_limits SET count = count + 1 WHERE bucket = ?").run(bucket);
    return 0;
  }

  forgiveAttempt(bucket: string): void {
    this.db.prepare("UPDATE rate_limits SET count = count - 1 WHERE bucket = ? AND count > 0").run(bucket);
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
      .run(`aud_${randomUUID()}`, userId, event, outcome, coarseAddress(clientIp));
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
      sessions: this.listSessions(userId).map(({ signedInAt, lastUsedAt, clientHint, agent }) => ({
        signedInAt,
        lastUsedAt,
        clientHint,
        agent,
      })),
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
    this.purge();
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

  /**
   * True when the database can be read and written. Backs the readiness probe.
   *
   * Writes for real. A full disk answers every read perfectly well, and a server that cannot store anything
   * should not be told that it is ready.
   */
  healthy(): boolean {
    try {
      this.db.prepare("SELECT 1 FROM users LIMIT 1").get();
      this.countAttempt("readiness", Number.MAX_SAFE_INTEGER, 60_000);
      return true;
    } catch {
      return false;
    }
  }
}

/** The database holds addresses, wrapped keys and hashes. Other users of the machine have no business there. */
function restrictToOwner(path: string): void {
  for (const file of [path, `${path}-wal`, `${path}-shm`]) {
    try {
      chmodSync(file, 0o600);
    } catch {
      // Not there, or on a volume without permissions. The database works either way.
    }
  }
}
