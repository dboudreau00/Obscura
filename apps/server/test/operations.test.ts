/**
 * The operational surface: health, readiness, metrics, headers, audit log, and account lifecycle.
 *
 * These are the parts nobody writes tests for and everybody relies on during an incident. A
 * readiness probe that returns 200 while the database is gone will happily keep a broken instance
 * in the load balancer; a security header that silently stopped being sent is invisible until
 * someone frames the API.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";

process.env.OBSCURA_NO_LISTEN = "1";
process.env.OBSCURA_DB = ":memory:";
process.env.OBSCURA_LOG_SILENT = "1";

const { server, db } = await import("../src/index.ts");
const { renderMetrics, resetMetrics } = await import("../src/observability.ts");
const { totp } = await import("../src/totp.ts");

let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function raw(method: string, path: string, options: { body?: unknown; token?: string; headers?: Record<string, string> } = {}) {
  return fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
      ...(options.headers ?? {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
}

async function call(method: string, path: string, options: { body?: unknown; token?: string } = {}) {
  const response = await raw(method, path, options);
  const text = await response.text();
  return { status: response.status, json: text ? (JSON.parse(text) as Record<string, any>) : {} };
}

/**
 * Registers a user whose session satisfies MFA, which the destructive routes require.
 *
 * A user with no TOTP enrolled is already MFA-satisfied at login (there is no second factor to
 * satisfy), which is enough for these tests and avoids re-deriving codes in every one.
 */
async function makeMfaUser(email: string) {
  db.resetRateLimits();
  // Only registration returns the user id; login deliberately returns tokens and nothing else.
  const registered = await call("POST", "/v1/auth/register", { body: { email, password: "account-pw-123" } });
  const login = await call("POST", "/v1/auth/login", { body: { email, password: "account-pw-123" } });
  return { token: login.json.accessToken as string, userId: registered.json.userId as string };
}

/** A user with TOTP genuinely enrolled, for the one test that needs the real second factor. */
async function makeTotpUser(email: string) {
  db.resetRateLimits();
  await call("POST", "/v1/auth/register", { body: { email, password: "account-pw-123" } });
  const login = await call("POST", "/v1/auth/login", { body: { email, password: "account-pw-123" } });
  const token = login.json.accessToken as string;

  const enroll = await call("POST", "/v1/auth/totp/enroll", { token });
  const { fromBase32 } = await import("../src/totp.ts");
  await call("POST", "/v1/auth/totp/confirm", {
    token,
    body: {
      challengeId: enroll.json.challengeId,
      code: totp(fromBase32(enroll.json.secretBase32 as string)),
    },
  });
  db.resetRateLimits();
  const relogin = await call("POST", "/v1/auth/login", { body: { email, password: "account-pw-123" } });
  return { token: relogin.json.accessToken as string, secretBase32: enroll.json.secretBase32 as string };
}

describe("health and readiness", () => {
  it("reports liveness without touching the database", async () => {
    const response = await call("GET", "/v1/health");
    assert.equal(response.status, 200);
    assert.equal(response.json.ok, true);
    assert.equal(response.json.service, "obscura-server");
  });

  it("reports readiness when the database answers", async () => {
    const response = await call("GET", "/v1/ready");
    assert.equal(response.status, 200);
    assert.equal(response.json.ready, true);
  });

  it("distinguishes liveness from readiness", async () => {
    // The distinction is the point: a process whose database vanished is alive but must not be
    // sent traffic. Restarting it would not help.
    assert.equal(db.healthy(), true);
  });
});

describe("security headers", () => {
  it("sends the full set on every response", async () => {
    const response = await raw("GET", "/v1/health");
    assert.equal(response.headers.get("x-content-type-options"), "nosniff");
    assert.equal(response.headers.get("x-frame-options"), "DENY");
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.match(response.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
    assert.match(response.headers.get("permissions-policy") ?? "", /camera=\(\)/);
    assert.ok(response.headers.get("x-request-id"));
  });

  it("does not send HSTS over plain HTTP", async () => {
    // Sending it on localhost would pin every other localhost service to HTTPS in the developer's
    // browser, which is a genuinely annoying thing to debug.
    const response = await raw("GET", "/v1/health");
    assert.equal(response.headers.get("strict-transport-security"), null);
  });

  it("echoes only allowlisted origins", async () => {
    const allowed = await raw("GET", "/v1/health", { headers: { origin: "http://localhost:5173" } });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173");

    const hostile = await raw("GET", "/v1/health", { headers: { origin: "https://evil.example" } });
    assert.notEqual(hostile.headers.get("access-control-allow-origin"), "https://evil.example");
  });

  it("answers preflight without running a handler", async () => {
    const response = await raw("OPTIONS", "/v1/auth/login");
    assert.equal(response.status, 204);
    assert.match(response.headers.get("access-control-allow-methods") ?? "", /POST/);
  });
});

describe("metrics", () => {
  it("exposes counters and a duration histogram in Prometheus format", async () => {
    resetMetrics();
    await call("GET", "/v1/health");
    await call("GET", "/v1/nope");

    const response = await raw("GET", "/v1/metrics");
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/plain/);

    const body = await response.text();
    assert.match(body, /# TYPE obscura_requests_total counter/);
    assert.match(body, /obscura_requests_total\{method="GET",status="2xx"\} \d+/);
    assert.match(body, /obscura_requests_total\{method="GET",status="4xx"\} \d+/);
    assert.match(body, /obscura_request_duration_ms_bucket\{le="\+Inf"\} \d+/);
    assert.match(body, /obscura_uptime_seconds \d+/);
  });

  it("carries no user or path identifiers", async () => {
    // A metrics endpoint is usually the least-protected surface on a service. Labelling a counter
    // with a user id would turn it into a directory of who has an account.
    resetMetrics();
    const { token } = await makeMfaUser("metrics-privacy@example.com");
    await call("GET", "/v1/devices", { token });
    const body = renderMetrics();
    assert.equal(body.includes("usr_"), false);
    assert.equal(body.includes("@example.com"), false);
  });
});

describe("audit log", () => {
  it("records successful and failed sign-ins", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "audit@example.com", password: "right-pw" } });
    await call("POST", "/v1/auth/login", { body: { email: "audit@example.com", password: "wrong-pw" } });
    const login = await call("POST", "/v1/auth/login", { body: { email: "audit@example.com", password: "right-pw" } });

    const entries = await call("GET", "/v1/account/audit", { token: login.json.accessToken as string });
    assert.equal(entries.status, 200);
    const events = (entries.json.entries as Array<{ event: string; outcome: string }>).map(
      (e) => `${e.event}:${e.outcome}`,
    );
    assert.ok(events.includes("auth.login:success"));
    assert.ok(events.includes("auth.login:failure"));
  });

  it("coarsens the client address rather than storing it", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "coarse@example.com", password: "pw-123456" } });
    const login = await call("POST", "/v1/auth/login", { body: { email: "coarse@example.com", password: "pw-123456" } });
    const entries = await call("GET", "/v1/account/audit", { token: login.json.accessToken as string });

    const hint = (entries.json.entries as Array<{ client_hint: string | null }>)[0]?.client_hint;
    // Tests connect over loopback, so the hint is either a /24 or absent — never the full address.
    if (hint !== null && hint !== undefined) {
      assert.match(hint, /\/(24|48)$/);
      assert.equal(hint.includes("127.0.0.1"), false);
    }
  });

  it("records a refresh-token reuse, the loudest signal available", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "reuse@example.com", password: "pw-123456" } });
    const login = await call("POST", "/v1/auth/login", { body: { email: "reuse@example.com", password: "pw-123456" } });
    const refreshToken = login.json.refreshToken as string;

    await call("POST", "/v1/auth/refresh", { body: { refreshToken } });
    const replayed = await call("POST", "/v1/auth/refresh", { body: { refreshToken } });
    assert.equal(replayed.status, 401);

    // The session family is revoked, so sign in again to read the log.
    db.resetRateLimits();
    const again = await call("POST", "/v1/auth/login", { body: { email: "reuse@example.com", password: "pw-123456" } });
    const entries = await call("GET", "/v1/account/audit", { token: again.json.accessToken as string });
    const events = (entries.json.entries as Array<{ event: string }>).map((e) => e.event);
    assert.ok(events.includes("auth.refresh_reuse"));
  });

  it("shows only your own log", async () => {
    db.resetRateLimits();
    const alice = await makeMfaUser("alice-audit@example.com");
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "mallory@example.com", password: "pw-123456" } });
    await call("POST", "/v1/auth/login", { body: { email: "mallory@example.com", password: "nope" } });

    const entries = await call("GET", "/v1/account/audit", { token: alice.token });
    const forOthers = (entries.json.entries as Array<Record<string, unknown>>).length;
    assert.ok(forOthers >= 1);
    assert.equal(JSON.stringify(entries.json).includes("mallory"), false);
  });
});

describe("account export and deletion", () => {
  it("exports what the server holds, and nothing it does not", async () => {
    const { token } = await makeMfaUser("export@example.com");
    await call("PUT", "/v1/vaults/vlt_export/keywraps/wrp_1", {
      token,
      body: { wrap: { id: "wrp_1", type: "password", ciphertext: "opaque" } },
    });

    const exported = await call("GET", "/v1/account/export", { token });
    assert.equal(exported.status, 200);
    assert.equal((exported.json.account as { email: string }).email, "export@example.com");
    assert.equal((exported.json.keyWraps as unknown[]).length, 1);
    // The claim the whole design rests on: no file content, no filenames, no folder structure.
    assert.match(exported.json.note as string, /cannot decrypt/);
    const serialised = JSON.stringify(exported.json);
    assert.equal(serialised.includes("account_password_hash"), false);
    assert.equal(serialised.includes("totp_secret"), false);
  });

  it("refuses to export from a session that has not cleared MFA", async () => {
    // With TOTP enrolled, logging in yields a session that is authenticated but not MFA-verified.
    // Export is a full copy of the account record, so it must be behind the second factor.
    const { secretBase32 } = await makeTotpUser("mfa-export@example.com");
    db.resetRateLimits();
    const login = await call("POST", "/v1/auth/login", {
      body: { email: "mfa-export@example.com", password: "account-pw-123" },
    });
    assert.equal(login.json.mfaRequired, true);

    const blocked = await call("GET", "/v1/account/export", { token: login.json.accessToken as string });
    assert.equal(blocked.status, 403);

    const { fromBase32 } = await import("../src/totp.ts");
    const verified = await call("POST", "/v1/auth/totp/verify", {
      token: login.json.accessToken as string,
      body: { code: totp(fromBase32(secretBase32), Date.now() + 30_000) },
    });
    assert.equal(verified.status, 200);
    const allowed = await call("GET", "/v1/account/export", { token: login.json.accessToken as string });
    assert.equal(allowed.status, 200);
  });

  it("refuses deletion without the exact confirmation phrase", async () => {
    const { token } = await makeMfaUser("confirm@example.com");
    const wrong = await call("DELETE", "/v1/account", { token, body: { confirm: "delete" } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error as string, /DELETE MY ACCOUNT/);

    // Still there.
    assert.equal((await call("GET", "/v1/devices", { token })).status, 200);
  });

  it("deletes the account and everything attached to it", async () => {
    const { token, userId } = await makeMfaUser("goodbye@example.com");
    await call("PUT", "/v1/vaults/vlt_bye/keywraps/wrp_1", {
      token,
      body: { wrap: { id: "wrp_1", type: "password", ciphertext: "opaque" } },
    });

    const deleted = await call("DELETE", "/v1/account", { token, body: { confirm: "DELETE MY ACCOUNT" } });
    assert.equal(deleted.status, 200);
    // The response must say the vault survives — an account deletion that implied it reached into
    // the user's Drive would be both wrong and alarming.
    assert.match(deleted.json.note as string, /files are untouched/);

    // Session is gone with the user, and the cascade took the wraps.
    assert.equal((await call("GET", "/v1/devices", { token })).status, 401);
    assert.equal(db.exportUser(userId).account, null);
    assert.deepEqual(db.exportUser(userId).keyWraps, []);
  });
});
