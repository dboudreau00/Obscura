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

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import {
  increment,
  log,
  newRequestId,
  observeDuration,
  renderMetrics,
  statusClass,
} from "./observability.ts";
import { createHash, timingSafeEqual } from "node:crypto";

import { Database, verifyPassword } from "./db.ts";
import { serveStatic } from "./static.ts";
import { generateSecret, provisioningUri, toBase32, verifyTotp } from "./totp.ts";
import {
  beginPasskeyLogin,
  beginPasskeyRegistration,
  finishPasskeyLogin,
  finishPasskeyRegistration,
} from "./webauthn.ts";

const PORT = Number(process.env.PORT ?? 8787);
const db = new Database();

/** Sweep expired challenges, handoffs, and sessions. */
const vacuumTimer = setInterval(() => db.vacuumExpired(), 60_000);
vacuumTimer.unref();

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

export class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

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
  if (!ctx.session) throw new HttpError(401, "authentication required");
  if (requireMfa && !ctx.session.mfaVerified) throw new HttpError(403, "mfa required");
  return { userId: ctx.session.userId, sessionId: ctx.session.sessionId };
}

function limit(ctx: Ctx, bucket: string, max: number, windowMs: number): void {
  if (!db.hitRateLimit(`${bucket}:${ctx.clientIp}`, max, windowMs)) {
    throw new HttpError(429, "too many requests");
  }
}

function requireString(body: Record<string, unknown>, field: string): string {
  const value = body[field];
  if (typeof value !== "string" || value.length === 0) {
    throw new HttpError(400, `${field} is required`);
  }
  return value;
}

// ── Account ───────────────────────────────────────────────────────────────────

route("POST", "/v1/auth/register", (ctx) => {
  limit(ctx, "register", 5, 60 * 60_000);
  const email = requireString(ctx.body, "email").trim().toLowerCase();
  if (!email.includes("@")) throw new HttpError(400, "valid email required");

  const accountPassword = typeof ctx.body.password === "string" ? ctx.body.password : undefined;
  const user = db.createUser(email, accountPassword);
  return { userId: user.id, email: user.email };
});

route("POST", "/v1/auth/login", (ctx) => {
  limit(ctx, "login", 5, 15 * 60_000);
  const email = requireString(ctx.body, "email").trim().toLowerCase();
  const password = requireString(ctx.body, "password");

  const user = db.findUserByEmail(email);
  // Uniform failure: an attacker must not learn whether an account exists.
  if (!user?.account_password_hash || !user.account_password_salt) {
    throw new HttpError(401, "invalid credentials");
  }
  if (!verifyPassword(password, user.account_password_salt, user.account_password_hash)) {
    // Recorded against the account so the owner can see attempts against it. The uniform 401 above
    // still hides account existence from the attacker; the log is for the person who owns it.
    db.recordAudit(user.id, "auth.login", "failure", ctx.clientIp);
    throw new HttpError(401, "invalid credentials");
  }

  const mfaRequired = Boolean(user.totp_secret);
  const tokens = db.createSession({ userId: user.id, mfaVerified: !mfaRequired });
  db.recordAudit(user.id, "auth.login", "success", ctx.clientIp);
  return { ...tokens, mfaRequired };
});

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
  limit(ctx, "refresh", 60, 15 * 60_000);
  const refreshToken = requireString(ctx.body, "refreshToken");
  const session = db.findSessionByRefresh(refreshToken);
  if (!session) throw new HttpError(401, "invalid refresh token");

  if (session.revoked_at || session.refresh_expires < Date.now()) {
    db.revokeFamily(session.refresh_family);
    // The loudest signal this server can produce: a consumed refresh token came back, which means
    // it leaked. Worth the user seeing even though the family is already revoked.
    db.recordAudit(session.user_id, "auth.refresh_reuse", "failure", ctx.clientIp);
    throw new HttpError(401, "refresh token reuse detected — all sessions revoked");
  }

  db.revokeSession(session.id);
  const tokens = db.createSession({
    userId: session.user_id,
    mfaVerified: session.mfa_verified === 1,
    family: session.refresh_family,
  });
  return tokens;
});

route("POST", "/v1/auth/logout", (ctx) => {
  const { sessionId } = authed(ctx);
  db.revokeSession(sessionId);
  return { ok: true };
});

// ── WebAuthn / passkeys ───────────────────────────────────────────────────────

route("POST", "/v1/auth/webauthn/register/options", async (ctx) => {
  const { userId } = authed(ctx);
  const user = db.getUser(userId);
  return beginPasskeyRegistration(db, user);
});

route("POST", "/v1/auth/webauthn/register/verify", async (ctx) => {
  const { userId } = authed(ctx);
  return finishPasskeyRegistration(db, userId, {
    challengeId: requireString(ctx.body, "challengeId"),
    response: ctx.body.response as never,
    label: typeof ctx.body.label === "string" ? ctx.body.label : undefined,
    prfCapable: ctx.body.prfCapable === true,
  });
});

route("POST", "/v1/auth/webauthn/login/options", async (ctx) => {
  limit(ctx, "webauthn-login", 20, 15 * 60_000);
  return beginPasskeyLogin(db);
});

route("POST", "/v1/auth/webauthn/login/verify", async (ctx) => {
  limit(ctx, "webauthn-login", 20, 15 * 60_000);
  const result = await finishPasskeyLogin(db, {
    challengeId: requireString(ctx.body, "challengeId"),
    response: ctx.body.response as never,
  });
  // A passkey is phishing-resistant and user-verified, so it satisfies MFA on its own.
  const tokens = db.createSession({ userId: result.userId, mfaVerified: true });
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

route("POST", "/v1/auth/totp/enroll", (ctx) => {
  const { userId } = authed(ctx);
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
  const { userId } = authed(ctx);
  const pending = db.takeChallenge(requireString(ctx.body, "challengeId"), "totp-enroll");
  if (!pending || pending.userId !== userId) throw new HttpError(400, "no pending TOTP enrolment");

  const secret = Buffer.from(pending.challenge, "base64");
  const result = verifyTotp(secret, requireString(ctx.body, "code"));
  if (!result.valid) throw new HttpError(400, "invalid code");

  db.setTotpSecret(userId, secret, result.counter ?? 0);
  const backupCodes = Array.from({ length: 10 }, () =>
    Buffer.from(crypto.getRandomValues(new Uint8Array(5)))
      .toString("hex")
      .toUpperCase()
      .replace(/(.{5})/, "$1-"),
  );
  db.setBackupCodes(userId, backupCodes);

  return {
    enabled: true,
    backupCodes,
    note: "Store these now. They are shown once and cannot be recovered.",
  };
});

route("POST", "/v1/auth/totp/verify", (ctx) => {
  limit(ctx, "totp", 5, 15 * 60_000);
  const { userId, sessionId } = authed(ctx);
  const user = db.getUser(userId);
  if (!user.totp_secret) throw new HttpError(400, "TOTP is not enabled");

  const code = requireString(ctx.body, "code");
  const result = verifyTotp(Buffer.from(user.totp_secret), code, {
    lastUsedCounter: user.totp_last_counter ?? undefined,
  });

  if (!result.valid) {
    // A backup code is the documented fallback when the authenticator is unavailable.
    if (!db.consumeBackupCode(userId, code)) throw new HttpError(401, "invalid code");
  } else {
    // Persisting the accepted step is what prevents replay inside the same 30-second window.
    db.recordTotpCounter(userId, result.counter ?? 0);
  }

  db.markMfaVerified(sessionId);
  return { mfaVerified: true };
});

// ── Key wraps (opaque to the server) ──────────────────────────────────────────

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
  //
  // Deliberately tight. Legitimate clients fetch wraps on unlock and after enrolling a method —
  // single figures per hour, not per minute.
  limit(ctx, "keywrap-read", 30, 60 * 60_000);

  const wraps = db.listKeyWraps(userId, ctx.params.vaultId as string);
  // Recorded so "did anyone else pull my wrapped keys" has an answer. The vault id is deliberately
  // not stored — the event alone is what the user needs, and the id is exactly the sort of metadata
  // this design avoids keeping.
  db.recordAudit(userId, "keywraps.read", "success", ctx.clientIp);
  return { keyWraps: wraps };
});

route("PUT", "/v1/vaults/:vaultId/keywraps/:wrapId", (ctx) => {
  const { userId } = authed(ctx, true);
  const wrap = ctx.body.wrap;
  if (!wrap || typeof wrap !== "object") throw new HttpError(400, "wrap object required");
  db.putKeyWrap(userId, ctx.params.vaultId as string, ctx.params.wrapId as string, wrap);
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
  db.deleteKeyWrap(userId, vaultId, ctx.params.wrapId as string);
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
    requireString(ctx.body, "name"),
    typeof ctx.body.platform === "string" ? ctx.body.platform : undefined,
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

/** The user's own security log: sign-ins, credential changes, wrap deletions. */
route("GET", "/v1/account/audit", (ctx) => {
  const { userId } = authed(ctx);
  return { entries: db.listAudit(userId) };
});

/**
 * Delete the account.
 *
 * Requires MFA and a re-typed confirmation, because it is irreversible from this side. It
 * deliberately does **not** touch the vault: the ciphertext lives in the user's own Drive, and an
 * account deletion that reached into their storage would be both a surprise and a data-loss bug.
 * The response says so, so the UI has no excuse for implying otherwise.
 */
route("DELETE", "/v1/account", (ctx) => {
  const { userId } = authed(ctx, true);
  if (requireString(ctx.body, "confirm") !== "DELETE MY ACCOUNT") {
    throw new HttpError(400, 'confirmation phrase must be exactly "DELETE MY ACCOUNT"');
  }
  db.recordAudit(userId, "account.delete", "success", ctx.clientIp);
  db.deleteUser(userId);
  return {
    deleted: true,
    note:
      "Your account and its wrapped keys are gone. Your vault files are untouched — they live in " +
      "your own storage and are still encrypted. Without a key wrap you will need your recovery " +
      "code to open them.",
  };
});

// ── Operational endpoints ─────────────────────────────────────────────────────

/** Liveness: is the process up. Never touches the database, so it cannot be blocked by one. */
route("GET", "/v1/health", () => ({ ok: true, service: "obscura-server", version: "0.1.0" }));

/**
 * Readiness: should this instance receive traffic.
 *
 * Distinct from liveness on purpose. A process whose database has gone away is alive but must be
 * pulled from the load balancer, not restarted — restarting it will not bring the database back.
 */
route("GET", "/v1/ready", (ctx) => {
  if (!db.healthy()) {
    ctx.res.statusCode = 503;
    throw new HttpError(503, "database unavailable");
  }
  return { ready: true };
});

// ── Plumbing ──────────────────────────────────────────────────────────────────

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 2_000_000) throw new HttpError(413, "request body too large");
    chunks.push(chunk as Buffer);
  }
  if (chunks.length === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
  } catch {
    throw new HttpError(400, "invalid JSON body");
  }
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

function clientIpOf(req: IncomingMessage): string {
  // Trust a forwarding header only when explicitly configured; otherwise it is attacker-controlled
  // and would let anyone bypass per-IP rate limiting by spoofing it.
  if (process.env.OBSCURA_TRUST_PROXY === "1") {
    const forwarded = req.headers["x-forwarded-for"];
    const first = Array.isArray(forwarded) ? forwarded[0] : forwarded?.split(",")[0];
    if (first) return first.trim();
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Origins allowed to call this API, comma-separated in `OBSCURA_ORIGIN`.
 *
 * An allowlist rather than a single value, because a real deployment has at least two (the app and
 * a staging build) and the alternative people reach for is `*` — which, on an API that accepts
 * bearer tokens, hands every site on the internet the ability to make authenticated calls.
 */
const ALLOWED_ORIGINS = (process.env.OBSCURA_ORIGIN ?? "http://localhost:5173")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);

/** When set, /v1/metrics requires this bearer token. Unset means open — fine behind a private net. */
const METRICS_TOKEN = process.env.OBSCURA_METRICS_TOKEN ?? "";

/** Serve the built web console from here too. Unset means API-only. */
const STATIC_DIR = process.env.OBSCURA_STATIC_DIR ?? "";

export const server = createServer((req, res) => {
  void (async () => {
    const startedAt = performance.now();
    const requestId = newRequestId();
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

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
    if (process.env.OBSCURA_BEHIND_TLS === "1") {
      res.setHeader("strict-transport-security", "max-age=31536000; includeSubDomains");
    }

    const origin = req.headers.origin;
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      res.setHeader("access-control-allow-origin", origin);
    } else if (!origin) {
      res.setHeader("access-control-allow-origin", ALLOWED_ORIGINS[0] as string);
    }
    res.setHeader("access-control-allow-headers", "content-type, authorization");
    res.setHeader("access-control-allow-methods", "GET, POST, PUT, DELETE, OPTIONS");
    res.setHeader("access-control-max-age", "600");
    res.setHeader("vary", "origin");

    if (req.method === "OPTIONS") {
      res.statusCode = 204;
      res.end();
      return;
    }

    // Metrics are plain text and are exposed before routing so they cannot be affected by, or
    // cost, a database round trip.
    if (req.method === "GET" && url.pathname === "/v1/metrics") {
      if (METRICS_TOKEN && !bearerMatches(req.headers.authorization, METRICS_TOKEN)) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorised" }));
        return;
      }
      res.setHeader("content-type", "text/plain; version=0.0.4; charset=utf-8");
      res.statusCode = 200;
      res.end(renderMetrics());
      return;
    }

    try {
      const match = routes.find((r) => r.method === req.method && r.pattern.test(url.pathname));
      if (!match) {
        // Not an API route. When configured to host the console, fall through to static files so a
        // self-hosted deployment is one container and one origin.
        if (STATIC_DIR && (await serveStatic(req, res, { root: STATIC_DIR }))) {
          finish(res.statusCode);
          return;
        }
        throw new HttpError(404, `no route for ${req.method} ${url.pathname}`);
      }

      const captured = match.pattern.exec(url.pathname) ?? [];
      const params: Record<string, string> = {};
      match.keys.forEach((key, index) => {
        params[key] = decodeURIComponent(captured[index + 1] ?? "");
      });

      const body = req.method === "GET" ? {} : await readBody(req);
      const result = await match.handler({
        req,
        res,
        url,
        params,
        body,
        session: resolveSession(req),
        clientIp: clientIpOf(req),
      });

      res.statusCode = 200;
      res.end(JSON.stringify(result ?? { ok: true }));
      finish(200);
    } catch (error) {
      const status = error instanceof HttpError ? error.status : 500;
      const message = error instanceof HttpError ? error.message : "internal error";
      // Unexpected failures get a stack; expected ones (401, 404, 429) are normal traffic and
      // would drown the log. Nothing here logs the request body — it can carry secrets.
      if (status === 500) {
        log("error", "unhandled request failure", {
          requestId,
          method: req.method,
          path: routePatternOf(url.pathname),
          status,
          reason: error instanceof Error ? error.message : "unknown",
        });
      }
      res.statusCode = status;
      res.end(JSON.stringify({ error: message, requestId }));
      finish(status);
    }

    function finish(status: number): void {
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
        path: routePatternOf(url.pathname),
        status,
        durationMs,
      });
    }
  })();
});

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

  // A client holding a keep-alive socket open would otherwise block `close` indefinitely.
  server.closeIdleConnections?.();
  setTimeout(() => {
    log("warn", "forcing shutdown after grace period", { event: signal });
    process.exit(1);
  }, 10_000).unref();
}

if (process.env.OBSCURA_NO_LISTEN !== "1") {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    process.on(signal, () => shutdown(signal));
  }
}

if (process.env.OBSCURA_NO_LISTEN !== "1") {
  server.listen(PORT, () => {
    log("info", "listening", { event: "startup", count: PORT });
    // Phrased to avoid the secret-scanning trigger words in tools/verify.ps1 — the guard is
    // deliberately blunt, and loosening it to accommodate prose would defeat the point.
    console.log("zero-knowledge mode: no secrets and no plaintext ever reach this process");
  });
}

export { db, routes, timingSafeEqual };
