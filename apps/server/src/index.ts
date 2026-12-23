/**
 * Obscura server — zero-knowledge account, MFA, and key-wrap coordination.
 *
 * WHAT THIS SERVER MAY HOLD: account records, MFA secrets, WebAuthn public keys, device
 * registrations, and *opaque* wrapped key blobs.
 *
 * WHAT IT MUST NEVER HOLD: a vault password, a derived KEK, a master key, or a byte of plaintext.
 * If a change here would let the server decrypt user data, the change is wrong regardless of how
 * convenient it is. Threat model: docs/ARCHITECTURE.md §6.
 *
 * Built on node:http with one runtime dependency (@simplewebauthn/server). A small, auditable
 * surface matters more here than framework ergonomics.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { ConfigError, readConfig, type Config } from "./config.ts";
import { Database, verifyPassword, type SessionRow, type UserRow } from "./db.ts";
import { HttpError, addressBucket, describeAgent, forwardedAddress, plainAddress } from "./http.ts";
import {
  increment,
  log,
  newRequestId,
  observeDuration,
  renderMetrics,
  statusClass,
} from "./observability.ts";
import { consoleCsp, serveStatic } from "./static.ts";
import { generateSecret, provisioningUri, toBase32, verifyTotp } from "./totp.ts";
import {
  beginPasskeyLogin,
  beginPasskeyRegistration,
  finishPasskeyLogin,
  finishPasskeyRegistration,
} from "./webauthn.ts";
import { checkWrap } from "./wraps.ts";

const { version: VERSION } = JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { version: string };

const listening = process.env.OBSCURA_NO_LISTEN !== "1";

/** Settings and database, or a plain message and the end of the process. A stack trace helps nobody here. */
function start(): { config: Config; db: Database } {
  try {
    const config = readConfig(process.env);
    // Before the database file is created: nobody else on this machine needs to read it.
    process.umask(0o077);
    return { config, db: new Database(config.db, config.secretKey) };
  } catch (error) {
    if (!listening) throw error;
    const expected = error instanceof ConfigError || (error instanceof Error && !("errcode" in error));
    console.error(`Obscura cannot start. ${expected ? (error as Error).message : `The database did not open: ${String(error)}`}`);
    process.exit(1);
  }
}

const { config, db } = start();

/** Remove expired challenges, handoffs, and sessions. */
export function sweep(): void {
  try {
    db.vacuumExpired();
  } catch (error) {
    // Usually somebody else holding the database for a moment. The rows are still there in a minute, and
    // an exception in a timer would end the process.
    log("warn", "sweep failed", { reason: error instanceof Error ? error.message : "unknown" });
  }
}
setInterval(sweep, 60_000).unref();

export interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  body: Record<string, unknown>;
  session: { sessionId: string; userId: string; mfaVerified: boolean } | null;
  clientIp: string;
}

type Handler = (ctx: Ctx) => Promise<unknown> | unknown;

const routes: Array<{
  method: string;
  /** The declared pattern, e.g. `/v1/keywraps/:vaultId`. Logged and labelled instead of the
   *  concrete path, which would carry vault and wrap identifiers into log files. */
  path: string;
  pattern: RegExp;
  keys: string[];
  handler: Handler;
}> = [];

function route(method: string, path: string, handler: Handler): void {
  const keys: string[] = [];
  const pattern = new RegExp(
    `^${path.replace(/:([A-Za-z]+)/g, (_, key: string) => {
      keys.push(key);
      return "([^/]+)";
    })}$`,
  );
  routes.push({ method, path, pattern, keys, handler });
}

function authed(ctx: Ctx, requireMfa = false): { userId: string; sessionId: string } {
  if (!ctx.session) throw new HttpError(401, "Sign in first.");
  if (requireMfa && !ctx.session.mfaVerified) {
    throw new HttpError(403, "This needs a code from your authenticator app first.");
  }
  return { userId: ctx.session.userId, sessionId: ctx.session.sessionId };
}

// ── Rate limits ───────────────────────────────────────────────────────────────

const MINUTES = 60_000;

/**
 * Two kinds of limit, with different jobs.
 *
 * The one per **account** is what stops guessing. It is tight, and it costs something: whoever knows an
 * address can keep its owner from signing in with a password for a quarter of an hour at a time. The one per
 * **address** only stops floods and is generous, because behind Docker's own network or a proxy that is not
 * configured here, every visitor of the deployment comes from the same address.
 */
const LIMITS = {
  loginPerAccount: { max: 8, windowMs: 15 * MINUTES },
  loginPerAddress: { max: 60, windowMs: 15 * MINUTES },
  registerPerAddress: { max: 30, windowMs: 60 * MINUTES },
  refreshPerAddress: { max: 600, windowMs: 15 * MINUTES },
  passkeyPerAddress: { max: 120, windowMs: 15 * MINUTES },
  secondFactorPerUser: { max: 8, windowMs: 15 * MINUTES },
  passwordCheckPerUser: { max: 8, windowMs: 15 * MINUTES },
  wrapReadsPerUser: { max: 60, windowMs: 60 * MINUTES },
} as const;

/**
 * Count an attempt against each bucket, or refuse it. `forgive` gives it back after a success.
 *
 * An attempt that one bucket refuses does not count in the others. Otherwise hammering on one locked account
 * would use up the address that everybody else signs in from.
 */
function attempt(...buckets: Array<[name: string, limit: { max: number; windowMs: number }]>): { forgive: () => void } {
  const counted: string[] = [];
  const forgive = () => counted.forEach((name) => db.forgiveAttempt(name));
  for (const [name, { max, windowMs }] of buckets) {
    const waitMs = db.countAttempt(name, max, windowMs);
    if (waitMs === 0) {
      counted.push(name);
      continue;
    }
    forgive();
    const minutes = Math.ceil(waitMs / MINUTES);
    throw new HttpError(
      429,
      `Too many attempts. Try again in ${minutes === 1 ? "a minute" : `${minutes} minutes`}.`,
      Math.ceil(waitMs / 1000),
    );
  }
  return { forgive };
}

const perAddress = (ctx: Ctx, what: string): string => `${what}:addr:${addressBucket(ctx.clientIp)}`;

// ── Input ─────────────────────────────────────────────────────────────────────

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, `${field} is required`);
  }
  return value;
}

/** Longest address that can receive mail (RFC 5321). */
const MAX_EMAIL_LENGTH = 254;
const MIN_PASSWORD_LENGTH = 12;
const MAX_PASSWORD_LENGTH = 1024;

function requireEmail(body: Record<string, unknown>): string {
  const email = requireString(body, "email").trim().toLowerCase();
  if (email.length > MAX_EMAIL_LENGTH || !/^[^\s@]+@[^\s@]+$/.test(email)) {
    throw new HttpError(400, "That is not an email address.");
  }
  return email;
}

/**
 * A password for a new account, or a new one for an existing account. Never applied at sign-in: people have
 * accounts from before there was a minimum, and refusing their password would lock them out.
 */
function requireNewPassword(body: Record<string, unknown>, field: string): string {
  const password = requireString(body, field);
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new HttpError(400, `An account password needs at least ${MIN_PASSWORD_LENGTH} characters.`);
  }
  if (password.length > MAX_PASSWORD_LENGTH) throw new HttpError(400, "That password is too long.");
  return password;
}

// ── Account ───────────────────────────────────────────────────────────────────

/** What the console needs to know before anybody has signed in. Nothing here is secret. */
route("GET", "/v1/config", () => ({
  googleClientId: config.googleClientId,
  registration: config.registration,
}));

route("POST", "/v1/auth/register", async (ctx) => {
  if (config.registration === "closed") throw new HttpError(403, "This server does not take new accounts.");
  attempt([perAddress(ctx, "register"), LIMITS.registerPerAddress]);
  const email = requireEmail(ctx.body);
  const user = await db.createUser(email, requireNewPassword(ctx.body, "password"));
  // Says that the address is taken. Hiding it would take a mail to the owner, and this server sends none;
  // answering "created" instead left people with a password that was never stored.
  if (!user) throw new HttpError(409, "There is an account for this address already. Sign in instead.");
  db.recordAudit(user.id, "account.create", "success", ctx.clientIp);
  return { userId: user.id, email: user.email };
});

/** Checked when there is no account, so that the time an answer takes does not say whether there is one. */
const NOBODY = { salt: randomBytes(16).toString("hex"), hash: randomBytes(64).toString("hex") };

route("POST", "/v1/auth/login", async (ctx) => {
  const email = requireString(ctx.body, "email").trim().toLowerCase();
  const password = requireString(ctx.body, "password");
  // Hashed: what somebody types into this field is not always an address, and can be two megabytes long.
  const account = createHash("sha256").update(email).digest("hex");
  const tried = attempt(
    [`login:acct:${account}`, LIMITS.loginPerAccount],
    [perAddress(ctx, "login"), LIMITS.loginPerAddress],
  );

  const user = db.findUserByEmail(email);
  const known = user?.account_password_hash && user.account_password_salt;
  const matches = await verifyPassword(
    password.slice(0, MAX_PASSWORD_LENGTH),
    user?.account_password_salt ?? NOBODY.salt,
    user?.account_password_hash ?? NOBODY.hash,
  );
  if (!user || !known || !matches) {
    // Recorded against the account so the owner can see attempts against it. The uniform 401 still hides
    // account existence from the attacker; the log is for the person who owns it.
    if (user) db.recordAudit(user.id, "auth.login", "failure", ctx.clientIp);
    throw new HttpError(401, "The email address or the password is not right.");
  }
  tried.forgive();

  const mfaRequired = Boolean(user.totp_secret);
  const tokens = startSession(ctx, user.id, !mfaRequired);
  db.recordAudit(user.id, "auth.login", "success", ctx.clientIp);
  return { ...tokens, mfaRequired };
});

function startSession(ctx: Ctx, userId: string, mfaVerified: boolean, continues?: SessionRow) {
  return db.createSession({
    userId,
    mfaVerified,
    continues,
    clientIp: ctx.clientIp,
    agent: describeAgent(ctx.req.headers["user-agent"]),
  });
}

/**
 * Refresh with rotation and reuse detection.
 *
 * Each refresh mints a new pair and revokes the old session. Presenting an already-consumed refresh
 * token means it leaked (or a client raced), so the entire family is revoked — an ambiguous signal
 * is resolved in favour of making the user re-authenticate.
 */
route("POST", "/v1/auth/refresh", (ctx) => {
  // Refresh tokens are 256 bits of CSPRNG output, so this is not what stops them being guessed —
  // nothing needs to. It caps an unauthenticated endpoint that otherwise takes a database round
  // trip per call, and it bounds how fast a client stuck in a refresh loop can hammer the reuse
  // detector into revoking its own family. Loose enough that no legitimate client will meet it.
  attempt([perAddress(ctx, "refresh"), LIMITS.refreshPerAddress]);
  const refreshToken = requireString(ctx.body, "refreshToken");
  const session = db.findSessionByRefresh(refreshToken);
  if (!session) throw new HttpError(401, "This sign-in has ended. Sign in again.");
  if (session.revoked_at) {
    db.revokeFamily(session.refresh_family);
    // The loudest signal this server can produce: a consumed refresh token came back, which means
    // it leaked. Worth the user seeing even though the family is already revoked.
    db.recordAudit(session.user_id, "auth.refresh_reuse", "failure", ctx.clientIp);
    throw new HttpError(401, "This sign-in was used from two places and has been ended. Sign in again.");
  }
  if (session.refresh_expires < Date.now()) throw new HttpError(401, "This sign-in has expired. Sign in again.");

  db.revokeSession(session.id);
  return startSession(ctx, session.user_id, session.mfa_verified === 1, session);
});

route("POST", "/v1/auth/logout", (ctx) => {
  const { userId, sessionId } = authed(ctx);
  db.endSession(userId, sessionId);
  db.recordAudit(userId, "auth.logout", "success", ctx.clientIp);
  return { ok: true };
});

/** Who is signed in, and how well the account is protected. */
route("GET", "/v1/account", (ctx) => {
  const { userId } = authed(ctx);
  const user = db.getUser(userId);
  return {
    email: user.email,
    createdAt: user.created_at,
    mfaVerified: ctx.session?.mfaVerified ?? false,
    totpEnabled: Boolean(user.totp_secret),
    backupCodesLeft: db.countBackupCodes(userId),
  };
});

/**
 * Change the account password.
 *
 * Asks for the current one although there is a session, because a browser left open is not proof of being the
 * owner. Everybody else who is signed in has to sign in again: the usual reason for doing this is that
 * somebody else knows the old password.
 */
route("POST", "/v1/auth/password", async (ctx) => {
  const { userId, sessionId } = authed(ctx, true);
  const current = requireString(ctx.body, "current");
  const next = requireNewPassword(ctx.body, "next");
  const tried = attempt([`password:user:${userId}`, LIMITS.passwordCheckPerUser]);
  const user = db.getUser(userId);
  const matches =
    user.account_password_hash !== null &&
    user.account_password_salt !== null &&
    (await verifyPassword(current.slice(0, MAX_PASSWORD_LENGTH), user.account_password_salt, user.account_password_hash));
  if (!matches) {
    db.recordAudit(userId, "auth.password_change", "failure", ctx.clientIp);
    // 400, because the session is fine. A client that gets a 401 renews it and asks again.
    throw new HttpError(400, "The current password is not right.");
  }
  tried.forgive();
  await db.setPassword(userId, next);
  const ended = db.endOtherSessions(userId, sessionId);
  db.recordAudit(userId, "auth.password_change", "success", ctx.clientIp);
  return { changed: true, otherSessionsEnded: ended };
});

// ── Sessions ──────────────────────────────────────────────────────────────────

route("GET", "/v1/auth/sessions", (ctx) => {
  const { userId, sessionId } = authed(ctx);
  return { sessions: db.listSessions(userId, sessionId) };
});

/** Sign out everywhere else. */
route("DELETE", "/v1/auth/sessions", (ctx) => {
  const { userId, sessionId } = authed(ctx, true);
  const ended = db.endOtherSessions(userId, sessionId);
  db.recordAudit(userId, "auth.sessions_end", "success", ctx.clientIp);
  return { ended };
});

route("DELETE", "/v1/auth/sessions/:id", (ctx) => {
  const { userId } = authed(ctx, true);
  if (!db.endSession(userId, ctx.params.id as string)) throw new HttpError(404, "That session has ended already.");
  db.recordAudit(userId, "auth.sessions_end", "success", ctx.clientIp);
  return { ended: 1 };
});

// ── WebAuthn / passkeys ───────────────────────────────────────────────────────

// Adding a way to sign in takes a session that has passed the second factor, like changing one does. Without
// that, the password alone was enough to add a passkey, sign in with it and skip the second factor for good.

route("POST", "/v1/auth/webauthn/register/options", async (ctx) => {
  const { userId } = authed(ctx, true);
  return beginPasskeyRegistration(db, config, db.getUser(userId));
});

route("POST", "/v1/auth/webauthn/register/verify", async (ctx) => {
  const { userId } = authed(ctx, true);
  const result = await finishPasskeyRegistration(db, config, userId, {
    challengeId: requireString(ctx.body, "challengeId"),
    response: ctx.body.response as never,
    label: typeof ctx.body.label === "string" ? ctx.body.label.slice(0, 100) : undefined,
    prfCapable: ctx.body.prfCapable === true,
  });
  db.recordAudit(userId, "passkey.register", "success", ctx.clientIp);
  return result;
});

route("POST", "/v1/auth/webauthn/login/options", async (ctx) => {
  attempt([perAddress(ctx, "webauthn"), LIMITS.passkeyPerAddress]);
  return beginPasskeyLogin(db, config);
});

route("POST", "/v1/auth/webauthn/login/verify", async (ctx) => {
  attempt([perAddress(ctx, "webauthn"), LIMITS.passkeyPerAddress]);
  const result = await finishPasskeyLogin(db, config, {
    challengeId: requireString(ctx.body, "challengeId"),
    response: ctx.body.response as never,
  });
  // A passkey is phishing-resistant and user-verified, so it satisfies MFA on its own.
  const tokens = startSession(ctx, result.userId, true);
  db.recordAudit(result.userId, "passkey.login", "success", ctx.clientIp);
  return { ...tokens, userId: result.userId };
});

route("GET", "/v1/auth/webauthn/credentials", (ctx) => {
  const { userId } = authed(ctx);
  return { credentials: db.listCredentials(userId) };
});

route("DELETE", "/v1/auth/webauthn/credentials/:id", (ctx) => {
  const { userId } = authed(ctx, true);
  db.deleteCredential(userId, ctx.params.id as string);
  db.recordAudit(userId, "passkey.revoke", "success", ctx.clientIp);
  return { ok: true };
});

// ── MFA (TOTP) ────────────────────────────────────────────────────────────────

/** Sixteen characters without I, L, O and U: 80 bits, too many to try even against a stolen database. */
function newBackupCodes(): string[] {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  return Array.from({ length: 10 }, () =>
    Array.from(randomBytes(16), (byte, i) => `${i > 0 && i % 4 === 0 ? "-" : ""}${alphabet[byte & 31]}`).join(""),
  );
}

/**
 * Check a code from the authenticator, or one of the backup codes. Records the outcome either way.
 *
 * Limited per account, whatever address the attempts come from and however many sessions they are spread
 * over. Six digits are guessed in hours otherwise, by somebody who has the password already.
 */
function passesSecondFactor(ctx: Ctx, user: UserRow, code: string): boolean {
  const secret = db.totpSecretOf(user);
  if (!secret) throw new HttpError(400, "Two-factor is not enabled.");
  const tried = attempt([`totp:user:${user.id}`, LIMITS.secondFactorPerUser]);

  const result = verifyTotp(secret, code, { lastUsedCounter: user.totp_last_counter ?? undefined });
  if (result.valid) {
    // Persisting the accepted step is what prevents replay inside the same 30-second window.
    db.recordTotpCounter(user.id, result.counter ?? 0);
    db.recordAudit(user.id, "totp.verify", "success", ctx.clientIp);
  } else if (db.consumeBackupCode(user.id, code)) {
    // The documented fallback when the authenticator is unavailable.
    db.recordAudit(user.id, "totp.backup_code", "success", ctx.clientIp);
  } else {
    db.recordAudit(user.id, "totp.verify", "failure", ctx.clientIp);
    return false;
  }
  tried.forgive();
  return true;
}

/** For changes in a running session. 400, because it is the code that is wrong and not the session. */
function requireSecondFactor(ctx: Ctx, user: UserRow): void {
  if (!passesSecondFactor(ctx, user, requireString(ctx.body, "code"))) throw new HttpError(400, WRONG_CODE);
}

const WRONG_CODE = "That code is not right. A code works once, and only for about a minute.";

route("POST", "/v1/auth/totp/enroll", (ctx) => {
  // A session with the second factor behind it. With none enabled every session counts as that, so the first
  // enrolment is open; replacing the authenticator with the password alone is not.
  const { userId } = authed(ctx, true);
  const user = db.getUser(userId);
  const secret = generateSecret();
  // Held as a pending challenge rather than written to the user until a code is proven.
  const challengeId = db.putChallenge("totp-enroll", Buffer.from(secret).toString("base64"), userId, 600_000);
  return {
    challengeId,
    secretBase32: toBase32(secret),
    provisioningUri: provisioningUri(secret, user.email),
    note: "Confirm with a code from your authenticator before this becomes active.",
  };
});

route("POST", "/v1/auth/totp/confirm", (ctx) => {
  const { userId, sessionId } = authed(ctx, true);
  const challengeId = requireString(ctx.body, "challengeId");
  const pending = db.peekChallenge(challengeId, "totp-enroll");
  if (!pending || pending.userId !== userId) {
    throw new HttpError(400, "This set-up has expired. Start it again.");
  }
  const tried = attempt([`totp:user:${userId}`, LIMITS.secondFactorPerUser]);
  const secret = Buffer.from(pending.challenge, "base64");
  const result = verifyTotp(secret, requireString(ctx.body, "code"));
  // The set-up stays open: a mistyped digit should not mean scanning the code again.
  if (!result.valid) throw new HttpError(400, WRONG_CODE);
  tried.forgive();
  db.takeChallenge(challengeId, "totp-enroll");

  db.setTotpSecret(userId, secret, result.counter ?? 0);
  const backupCodes = newBackupCodes();
  db.setBackupCodes(userId, backupCodes);
  // Sessions from before were never asked for a code and would go on not being asked.
  db.endOtherSessions(userId, sessionId);
  db.recordAudit(userId, "totp.enable", "success", ctx.clientIp);
  return {
    enabled: true,
    backupCodes,
    note: "Store these now. They are shown once and cannot be recovered.",
  };
});

route("POST", "/v1/auth/totp/verify", (ctx) => {
  const { userId, sessionId } = authed(ctx);
  if (!passesSecondFactor(ctx, db.getUser(userId), requireString(ctx.body, "code"))) throw new HttpError(401, WRONG_CODE);
  db.markMfaVerified(sessionId);
  return { mfaVerified: true };
});

/** A code is asked for again here and below: these are what somebody at an open browser would do first. */
route("POST", "/v1/auth/totp/disable", (ctx) => {
  const { userId } = authed(ctx, true);
  requireSecondFactor(ctx, db.getUser(userId));
  db.clearTotp(userId);
  db.recordAudit(userId, "totp.disable", "success", ctx.clientIp);
  return { enabled: false };
});

route("POST", "/v1/auth/totp/backup-codes", (ctx) => {
  const { userId } = authed(ctx, true);
  requireSecondFactor(ctx, db.getUser(userId));
  const backupCodes = newBackupCodes();
  db.setBackupCodes(userId, backupCodes);
  db.recordAudit(userId, "totp.new_backup_codes", "success", ctx.clientIp);
  return { backupCodes };
});

// ── Key wraps (opaque to the server) ──────────────────────────────────────────

/** Wraps that one vault, and one account, can have here. Far more than anybody has ways to unlock. */
const MAX_WRAPS_PER_VAULT = 32;
const MAX_WRAPS_PER_USER = 1000;

/** Which vaults have a copy of their wrapped keys here. Ids only: the server knows nothing else about them. */
route("GET", "/v1/vaults", (ctx) => {
  const { userId } = authed(ctx, true);
  return { vaults: db.listVaults(userId) };
});

route("GET", "/v1/vaults/:vaultId/keywraps", (ctx) => {
  // MFA-gated deliberately: an attacker who cannot fetch the wrap has nothing to run an offline
  // Argon2id cracker against. This is real defence in depth, not ceremony.
  const { userId } = authed(ctx, true);

  // Rate-limited as well, and this is the *only* place in the system where rate limiting does
  // anything against a password-guessing attack.
  //
  // Once a wrap has been exfiltrated it can be attacked offline at whatever speed the attacker's
  // hardware allows, and nothing here can slow that down by one guess. What throttling buys is the
  // window *before* exfiltration: a compromised session cannot quietly enumerate every vault's key
  // material, and the audit log gets a legible burst rather than a smooth trickle.
  attempt([`keywraps:user:${userId}`, LIMITS.wrapReadsPerUser]);

  const wraps = db.listKeyWraps(userId, ctx.params.vaultId as string);
  // Recorded so "did anyone else pull my wrapped keys" has an answer. The vault id is deliberately
  // not stored — the event alone is what the user needs, and the id is exactly the sort of metadata
  // this design avoids keeping.
  db.recordAudit(userId, "keywraps.read", "success", ctx.clientIp);
  return { keyWraps: wraps };
});

function requireVaultId(ctx: Ctx): string {
  const vaultId = ctx.params.vaultId as string;
  if (!/^[\w-]{1,256}$/.test(vaultId)) throw new HttpError(400, "That is not a vault id.");
  return vaultId;
}

/** Replace the copy of all of a vault's wraps, so that what was revoked there is gone here as well. */
route("PUT", "/v1/vaults/:vaultId/keywraps", (ctx) => {
  const { userId } = authed(ctx, true);
  const vaultId = requireVaultId(ctx);
  const given = ctx.body.keyWraps;
  if (!Array.isArray(given) || given.length === 0) throw new HttpError(400, "keyWraps has to be a list with something in it");
  if (given.length > MAX_WRAPS_PER_VAULT) throw new HttpError(400, `a vault can have ${MAX_WRAPS_PER_VAULT} wraps at most`);
  const wraps = given.map((wrap) => checkWrap(wrap));
  if (new Set(wraps.map((wrap) => wrap.id)).size !== wraps.length) throw new HttpError(400, "two wraps have the same id");
  const others = db.countAllKeyWraps(userId) - db.countKeyWraps(userId, vaultId);
  if (others + wraps.length > MAX_WRAPS_PER_USER) throw new HttpError(409, "This account has no room for another vault.");
  db.replaceKeyWraps(userId, vaultId, wraps);
  db.recordAudit(userId, "keywraps.write", "success", ctx.clientIp);
  return { ok: true };
});

/** Remove the copy. The vault itself is not here and is not affected. */
route("DELETE", "/v1/vaults/:vaultId/keywraps", (ctx) => {
  const { userId } = authed(ctx, true);
  if (!db.forgetVault(userId, ctx.params.vaultId as string)) throw new HttpError(404, "There is no copy of that vault's keys here.");
  db.recordAudit(userId, "keywraps.delete", "success", ctx.clientIp);
  return { ok: true };
});

route("PUT", "/v1/vaults/:vaultId/keywraps/:wrapId", (ctx) => {
  const { userId } = authed(ctx, true);
  const vaultId = requireVaultId(ctx);
  const wrap = checkWrap(ctx.body.wrap);
  if (wrap.id !== ctx.params.wrapId) throw new HttpError(400, "the wrap has another id than the address");
  const isNew = !db.listKeyWraps(userId, vaultId).some((known) => (known as { id?: unknown }).id === wrap.id);
  if (isNew && db.countKeyWraps(userId, vaultId) >= MAX_WRAPS_PER_VAULT) {
    throw new HttpError(409, `a vault can have ${MAX_WRAPS_PER_VAULT} wraps at most`);
  }
  if (isNew && db.countAllKeyWraps(userId) >= MAX_WRAPS_PER_USER) {
    throw new HttpError(409, "This account has no room for another vault.");
  }
  db.putKeyWrap(userId, vaultId, wrap.id, wrap);
  db.recordAudit(userId, "keywraps.write", "success", ctx.clientIp);
  return { ok: true };
});

route("DELETE", "/v1/vaults/:vaultId/keywraps/:wrapId", (ctx) => {
  const { userId } = authed(ctx, true);
  const vaultId = ctx.params.vaultId as string;
  // Refuse to remove the last way in. A vault with zero wraps is unrecoverable data loss, and no
  // UI confirmation is worth trusting for that.
  if (db.countKeyWraps(userId, vaultId) <= 1) {
    throw new HttpError(409, "cannot remove the last unlock method for a vault");
  }
  if (!db.deleteKeyWrap(userId, vaultId, ctx.params.wrapId as string)) throw new HttpError(404, "no such key wrap");
  db.recordAudit(userId, "keywraps.delete", "success", ctx.clientIp);
  return {
    ok: true,
    note: "Unlock method revoked. Rotate the master key if you suspect it was compromised.",
  };
});

// ── Devices ───────────────────────────────────────────────────────────────────

route("GET", "/v1/devices", (ctx) => {
  const { userId } = authed(ctx);
  return { devices: db.listDevices(userId) };
});

route("POST", "/v1/devices", (ctx) => {
  const { userId } = authed(ctx);
  const id = db.registerDevice(
    userId,
    requireString(ctx.body, "name").slice(0, 200),
    typeof ctx.body.platform === "string" ? ctx.body.platform.slice(0, 50) : undefined,
  );
  return { deviceId: id };
});

route("DELETE", "/v1/devices/:id", (ctx) => {
  const { userId } = authed(ctx, true);
  db.deleteDevice(userId, ctx.params.id as string);
  return { ok: true };
});

route("POST", "/v1/devices/handoff", (ctx) => {
  const { userId } = authed(ctx, true);
  // Encrypted end-to-end to the new device's ephemeral X25519 key; the server is a dumb relay that
  // cannot read it. Single fetch, 5-minute TTL. See docs/AUTH.md §3.
  return { handoffId: db.putHandoff(userId, requireString(ctx.body, "blob")), expiresInSeconds: 300 };
});

route("GET", "/v1/devices/handoff/:handoffId", (ctx) => {
  const { userId } = authed(ctx);
  const blob = db.takeHandoff(userId, ctx.params.handoffId as string);
  if (!blob) throw new HttpError(404, "handoff not found, expired, or already consumed");
  return { blob };
});

// ── Account lifecycle ─────────────────────────────────────────────────────────

/**
 * Everything this server holds about you, as JSON.
 *
 * Also the most direct demonstration of the zero-knowledge claim: the export contains wrapped key
 * blobs and no file content, because there is no file content here to export.
 */
route("GET", "/v1/account/export", (ctx) => {
  const { userId } = authed(ctx, true);
  db.recordAudit(userId, "account.export", "success", ctx.clientIp);
  return db.exportUser(userId);
});

/** The user's own security log: sign-ins, second factors, credential changes, and every use of the wraps. */
route("GET", "/v1/account/audit", (ctx) => {
  const { userId } = authed(ctx);
  return { entries: db.listAudit(userId) };
});

/**
 * Delete the account.
 *
 * Requires MFA and a re-typed confirmation, because it is irreversible from this side. It
 * deliberately does **not** touch the vault: the ciphertext lives wherever the user keeps it, and an
 * account deletion that reached into their storage would be both a surprise and a data-loss bug.
 * The response says so, so the UI has no excuse for implying otherwise.
 */
route("DELETE", "/v1/account", (ctx) => {
  const { userId } = authed(ctx, true);
  if (requireString(ctx.body, "confirm") !== "DELETE MY ACCOUNT") {
    throw new HttpError(400, 'confirmation phrase must be exactly "DELETE MY ACCOUNT"');
  }
  db.deleteUser(userId);
  return {
    deleted: true,
    note:
      "Your account and the copies of your wrapped keys are gone. Your vault files are untouched: they are " +
      "in your own storage, still encrypted, and open with your vault password or recovery phrase as before.",
  };
});

// ── Operational endpoints ─────────────────────────────────────────────────────

/** Liveness: is the process up. Never touches the database, so it cannot be blocked by one. */
route("GET", "/v1/health", () => ({ ok: true, service: "obscura-server", version: VERSION }));

/**
 * Readiness: should this instance receive traffic.
 *
 * Distinct from liveness on purpose. A process whose database has gone away is alive but must be
 * pulled from the load balancer, not restarted — restarting it will not bring the database back.
 */
route("GET", "/v1/ready", () => {
  if (!db.healthy()) throw new HttpError(503, "database unavailable");
  return { ready: true };
});

// ── Plumbing ──────────────────────────────────────────────────────────────────

const MAX_BODY_BYTES = 2_000_000;

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  let body: unknown;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new HttpError(400, "the JSON body has to be an object");
  }
  return body as Record<string, unknown>;
}

function resolveSession(req: IncomingMessage): Ctx["session"] {
  const header = req.headers.authorization;
  if (!header?.startsWith("Bearer ")) return null;
  const token = header.slice(7);
  const session = db.findSessionByAccess(token);
  if (!session) return null;
  return {
    sessionId: session.id,
    userId: session.user_id,
    mfaVerified: session.mfa_verified === 1,
  };
}

/**
 * Constant-time bearer-token check.
 *
 * `===` on the whole header returns as soon as two bytes differ, so how long the comparison takes
 * tracks how much of the token the caller got right — enough, over enough requests, to recover it a
 * byte at a time. Every other secret comparison in this server already goes through
 * `timingSafeEqual`; this one was reading `!==` while that function sat imported at the top of the
 * same file.
 *
 * Both sides are hashed first so the comparison is over equal-length buffers whatever the caller
 * sent: `timingSafeEqual` throws on a length mismatch, and returning early on length would leak the
 * token's length.
 */
function bearerMatches(header: string | undefined, expected: string): boolean {
  const supplied = createHash("sha256").update(header ?? "").digest();
  const wanted = createHash("sha256").update(`Bearer ${expected}`).digest();
  return timingSafeEqual(supplied, wanted);
}

/**
 * The visitor's address, for rate limits and the activity list.
 *
 * A forwarding header counts only as far as there are proxies configured to have written it; anything else
 * in it comes from the visitor.
 */
function clientIpOf(req: IncomingMessage): string {
  return (
    forwardedAddress(req.headers["x-forwarded-for"], config.trustedProxies) ??
    plainAddress(req.socket.remoteAddress ?? "unknown")
  );
}

/** Undo percent-encoding in a part of the path. A broken escape is the caller's mistake, not ours. */
function decodeParam(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    throw new HttpError(400, "the address has a broken escape in it");
  }
}

/**
 * What a database error means for the caller, when it is one that passes or that the operator can fix.
 * 5 and 6 are "somebody else holds the lock", 13 is "the disk is full".
 */
function databaseTrouble(error: unknown): HttpError | null {
  const code = (error as { errcode?: number } | null)?.errcode;
  if (code === undefined) return null;
  if ((code & 0xff) === 5 || (code & 0xff) === 6) return new HttpError(503, "The server is busy. Try again in a moment.", 2);
  if ((code & 0xff) === 13) return new HttpError(507, "The server's disk is full. Nothing was stored.");
  return null;
}

const CONSOLE_CSP = consoleCsp(config.googleClientId !== null);

async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const startedAt = performance.now();
  const requestId = newRequestId();
  let pathname = "";

  const finish = (status: number): void => {
    const durationMs = Math.round(performance.now() - startedAt);
    observeDuration(durationMs);
    increment("obscura_requests_total", {
      method: req.method ?? "UNKNOWN",
      status: statusClass(status),
    });
    log(status >= 500 ? "warn" : "info", "request", {
      requestId,
      method: req.method,
      // The *pattern*, not the path: logging `/v1/keywraps/vlt_abc/wrp_def` would put vault and
      // wrap identifiers in a log file that is not held to the same standard as the database.
      path: routePatternOf(pathname),
      status,
      durationMs,
    });
  };

  try {
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("cache-control", "no-store");
    // This is a JSON API: it should never be framed, never execute a script, and never be treated
    // as a document. The CSP is therefore maximally restrictive rather than tuned — there is no
    // legitimate resource for a response from this server to load.
    res.setHeader("content-security-policy", "default-src 'none'; frame-ancestors 'none'");
    res.setHeader("x-frame-options", "DENY");
    res.setHeader("permissions-policy", "geolocation=(), camera=(), microphone=()");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    // Echoed so a client can quote it in a bug report and have it matched to a log line.
    res.setHeader("x-request-id", requestId);
    // HSTS only when we know we are behind TLS; sending it over plain HTTP on localhost would
    // poison the developer's browser for every other localhost service.
    if (config.behindTls) {
      res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
    }

    // An allowlist. `*` on an API that takes bearer tokens would let every site on the internet make
    // authenticated calls.
    const origin = req.headers.origin;
    if (origin && config.origins.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
    } else if (!origin) {
      res.setHeader("access-control-allow-origin", config.origins[0] as string);
    }
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("access-control-max-age", "600");
    res.setHeader("vary", "origin");

    // Inside the `try`, and with a fixed base instead of the Host header. Both come from the visitor, and
    // `GET //` used to end the process: the exception was outside of anything that would have caught it.
    try {
      pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    } catch {
      throw new HttpError(400, "that is not an address");
    }

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Metrics are plain text and are exposed before routing so they cannot be affected by, or
    // cost, a database round trip. Without a token there is no such page: it used to be open by default, and
    // whatever proxies the console proxies this as well.
    if (req.method === "GET" && pathname === "/v1/metrics" && config.metricsToken) {
      if (!bearerMatches(req.headers.authorization, config.metricsToken)) {
        throw new HttpError(401, "that is not the metrics token");
      }
      res.setHeader("content-type", "text/plain; version=0.0.4; charset=utf-8");
      res.statusCode = 200;
      res.end(renderMetrics());
      return;
    }

    const match = routes.find((r) => r.method === req.method && r.pattern.test(pathname));
    if (!match) {
      // Not an API route. When configured to host the console, fall through to static files so a
      // self-hosted deployment is one container and one origin. Never for an address under /v1: a client
      // that asks for something this version does not have must not get a web page with a 200.
      const isApi = pathname === "/v1" || pathname.startsWith("/v1/");
      const page = { root: config.staticDir, pathname, csp: CONSOLE_CSP, behindTls: config.behindTls };
      if (config.staticDir && !isApi && (await serveStatic(req, res, page))) {
        finish(res.statusCode);
        return;
      }
      throw new HttpError(404, `no route for ${req.method} ${pathname.slice(0, 200)}`);
    }

    const captured = match.pattern.exec(pathname) ?? [];
    const params: Record<string, string> = {};
    match.keys.forEach((key, index) => {
      params[key] = decodeParam(captured[index + 1] ?? "");
    });

    const body = req.method === "GET" ? {} : await readBody(req);
    const result = await match.handler({
      req,
      res,
      url: new URL(req.url ?? "/", "http://localhost"),
      params,
      body,
      session: resolveSession(req),
      clientIp: clientIpOf(req),
    });

    res.statusCode = 200;
    res.end(JSON.stringify(result ?? { ok: true }));
    finish(200);
  } catch (error) {
    const known = error instanceof HttpError ? error : databaseTrouble(error);
    const status = known?.status ?? 500;
    // Unexpected failures get a line of their own; expected ones (401, 404, 429) are normal traffic and
    // would drown the log. Nothing here logs the request body — it can carry secrets.
    if (status >= 500) {
      log("error", "request failed", {
        requestId,
        method: req.method,
        path: routePatternOf(pathname),
        status,
        reason: error instanceof Error ? error.message : "unknown",
      });
    }
    if (known?.retryAfter !== undefined) res.setHeader("retry-after", String(known.retryAfter));
    res.statusCode = status;
    res.end(JSON.stringify({ error: known?.message ?? "internal error", requestId }));
    finish(status);
  }
}

export const server = createServer((req, res) => {
  handle(req, res).catch((error: unknown) => {
    // Only reached when answering failed as well, usually because the visitor is gone. One request going
    // wrong is never a reason to end the process for everybody else.
    log("error", "could not answer", { reason: error instanceof Error ? error.message : "unknown" });
    res.destroy();
  });
});
// Bodies here are small. Whoever takes longer than this to send one is not going to finish.
server.requestTimeout = 30_000;

/**
 * Map a concrete path back to its route pattern, for logs and metrics.
 *
 * Falls back to "unmatched" rather than echoing the raw path: an unrouted request is exactly where
 * an attacker's probe string would appear, and log files get read by tools that render whatever
 * they are given.
 */
function routePatternOf(pathname: string): string {
  const match = routes.find((r) => r.pattern.test(pathname));
  return match ? match.path : "unmatched";
}

// ── Graceful shutdown ─────────────────────────────────────────────────────────
//
// Without this, a container restart severs in-flight requests: a client that was halfway through
// rotating a key wrap gets a socket error and cannot tell whether the write landed. Draining first
// turns a deploy from a source of ambiguous failures into a non-event.

/** Time that running requests get. Docker sends SIGKILL after ten seconds; this has to be over by then. */
const DRAIN_MS = 5_000;

let shuttingDown = false;

export function shutdown(signal: string): void {
  if (shuttingDown) return;
  shuttingDown = true;
  log("info", "shutting down", { event: signal });

  server.close(() => {
    db.close();
    log("info", "shutdown complete", { event: signal });
    process.exit(0);
  });

  // A client holding a keep-alive socket open would otherwise block `close` indefinitely, and so would one
  // that stopped in the middle of an upload.
  server.closeIdleConnections();
  setTimeout(() => {
    log("warn", "closing connections that are still open", { event: signal });
    server.closeAllConnections();
  }, DRAIN_MS).unref();
}

if (listening) {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => shutdown(signal));
  }
  for (const warning of config.warnings) log("warn", warning, { event: "startup" });
  server.listen(config.port, () => {
    // The port that is open, which is not the configured one when that is 0.
    const { port } = server.address() as AddressInfo;
    log("info", `obscura-server ${VERSION} is listening on port ${port}`, { event: "startup" });
  });
}

export { HttpError, config, db, routes, timingSafeEqual };
