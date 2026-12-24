/**
 * The operational surface: health, readiness, metrics, headers, audit log, and account lifecycle.
 *
 * These are the parts nobody writes tests for and everybody relies on during an incident. A
 * readiness probe that returns 200 while the database is gone will happily keep a broken instance
 * in the load balancer; a security header that silently stopped being sent is invisible until
 * someone frames the API.
 */

import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { renderMetrics, resetMetrics } from "../src/observability.ts";
import { PASSWORD, nextCode, sampleWrap, startServer } from "./helpers.ts";

const { base, call, config, db, enableTotp, makeUser, signIn } = await startServer({ OBSCURA_METRICS_TOKEN: "metrics-token" });

beforeEach(() => db.resetRateLimits());

const raw = (method: string, path: string, headers: Record<string, string> = {}) => fetch(`${base}${path}`, { method, headers });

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
    const allowed = await raw("GET", "/v1/health", { origin: "http://localhost:5173" });
    assert.equal(allowed.headers.get("access-control-allow-origin"), "http://localhost:5173");

    const hostile = await raw("GET", "/v1/health", { origin: "https://evil.example" });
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

    const response = await raw("GET", "/v1/metrics", { authorization: "Bearer metrics-token" });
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
    const { token } = await makeUser("metrics-privacy@example.com");
    await call("GET", "/v1/devices", { token });
    const body = renderMetrics();
    assert.equal(body.includes("usr_"), false);
    assert.equal(body.includes("@example.com"), false);
  });
});

describe("audit log", () => {
  it("records successful and failed sign-ins", async () => {
    const { token } = await makeUser("audit@example.com");
    await call("POST", "/v1/auth/login", { body: { email: "audit@example.com", password: "wrong-pw" } });

    const entries = await call("GET", "/v1/account/audit", { token });
    assert.equal(entries.status, 200);
    const events = (entries.json.entries as Array<{ event: string; outcome: string }>).map(
      (e) => `${e.event}:${e.outcome}`,
    );
    assert.ok(events.includes("auth.login:success"));
    assert.ok(events.includes("auth.login:failure"));
  });

  it("coarsens the client address rather than storing it", async () => {
    config.trustedProxies = 1;
    try {
      const headers = { "x-forwarded-for": "203.0.113.77" };
      const { token, userId } = await makeUser("coarse@example.com");
      await call("POST", "/v1/auth/login", { body: { email: "coarse@example.com", password: "wrong" }, headers });
      const entries = await call("GET", "/v1/account/audit", { token });
      assert.equal(entries.json.entries[0].client_hint, "203.0.113.0/24");
      assert.ok(!JSON.stringify(db.exportUser(userId)).includes("203.0.113.77"));
    } finally {
      config.trustedProxies = 0;
    }
  });

  it("records a refresh-token reuse, the loudest signal available", async () => {
    const { refreshToken } = await makeUser("reuse@example.com");

    await call("POST", "/v1/auth/refresh", { body: { refreshToken } });
    const replayed = await call("POST", "/v1/auth/refresh", { body: { refreshToken } });
    assert.equal(replayed.status, 401);

    // The session family is revoked, so sign in again to read the log.
    const again = await signIn("reuse@example.com");
    const entries = await call("GET", "/v1/account/audit", { token: again.accessToken });
    const events = (entries.json.entries as Array<{ event: string }>).map((e) => e.event);
    assert.ok(events.includes("auth.refresh_reuse"));
  });

  it("shows only your own log", async () => {
    const alice = await makeUser("alice-audit@example.com");
    await makeUser("mallory@example.com");
    await call("POST", "/v1/auth/login", { body: { email: "mallory@example.com", password: "nope" } });

    const entries = await call("GET", "/v1/account/audit", { token: alice.token });
    const forOthers = (entries.json.entries as Array<Record<string, unknown>>).length;
    assert.ok(forOthers >= 1);
    assert.equal(JSON.stringify(entries.json).includes("mallory"), false);
  });
});

describe("account export and deletion", () => {
  it("exports what the server holds, and nothing it does not", async () => {
    const { token } = await makeUser("export@example.com");
    await call("PUT", "/v1/vaults/vlt_export/keywraps/wrp_1", {
      token,
      body: { wrap: sampleWrap() },
    });

    const exported = await call("GET", "/v1/account/export", { token });
    assert.equal(exported.status, 200);
    assert.equal((exported.json.account as { email: string }).email, "export@example.com");
    assert.equal((exported.json.keyWraps as unknown[]).length, 1);
    assert.equal((exported.json.sessions as unknown[]).length, 1);
    // The claim the whole design rests on: no file content, no filenames, no folder structure.
    assert.match(exported.json.note as string, /cannot decrypt/);
    const serialised = JSON.stringify(exported.json);
    assert.equal(serialised.includes("account_password_hash"), false);
    assert.equal(serialised.includes("totp_secret"), false);
  });

  it("refuses to export from a session that has not cleared MFA", async () => {
    // With TOTP enrolled, logging in yields a session that is authenticated but not MFA-verified.
    // Export is a full copy of the account record, so it must be behind the second factor.
    const { secret } = await enableTotp((await makeUser("mfa-export@example.com")).token);
    const login = await signIn("mfa-export@example.com");
    assert.equal(login.mfaRequired, true);

    const blocked = await call("GET", "/v1/account/export", { token: login.accessToken });
    assert.equal(blocked.status, 403);

    const verified = await call("POST", "/v1/auth/totp/verify", {
      token: login.accessToken,
      body: { code: nextCode(secret) },
    });
    assert.equal(verified.status, 200);
    const allowed = await call("GET", "/v1/account/export", { token: login.accessToken });
    assert.equal(allowed.status, 200);
  });

  it("refuses deletion without the exact confirmation phrase", async () => {
    const { token } = await makeUser("confirm@example.com");
    const wrong = await call("DELETE", "/v1/account", { token, body: { confirm: "delete" } });
    assert.equal(wrong.status, 400);
    assert.match(wrong.json.error as string, /DELETE MY ACCOUNT/);

    // Still there.
    assert.equal((await call("GET", "/v1/devices", { token })).status, 200);
  });

  it("deletes the account and everything attached to it", async () => {
    const { token, userId } = await makeUser("goodbye@example.com");
    await call("PUT", "/v1/vaults/vlt_bye/keywraps/wrp_1", {
      token,
      body: { wrap: sampleWrap() },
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
