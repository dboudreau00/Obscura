import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";

process.env.OBSCURA_NO_LISTEN = "1";
process.env.OBSCURA_DB = ":memory:";

const { server, db } = await import("../src/index.ts");
const { totp } = await import("../src/totp.ts");

let base = "";

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function call(
  method: string,
  path: string,
  options: { body?: unknown; token?: string } = {},
): Promise<{ status: number; json: Record<string, any> }> {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
    },
    body: options.body === undefined ? undefined : JSON.stringify(options.body),
  });
  const text = await response.text();
  return { status: response.status, json: text ? JSON.parse(text) : {} };
}

/** Registers a user and returns an access token, optionally with TOTP already enabled. */
async function makeUser(email: string, withTotp = false) {
  // The per-IP limits are deliberately strict, and every test shares 127.0.0.1. Reset the buckets
  // so setup does not exhaust them; the rate-limiting test below opts out of this and proves the
  // limiter actually works.
  db.resetRateLimits();
  await call("POST", "/v1/auth/register", { body: { email, password: "account-pw-123" } });
  const login = await call("POST", "/v1/auth/login", { body: { email, password: "account-pw-123" } });
  let token = login.json.accessToken as string;

  if (withTotp) {
    const enroll = await call("POST", "/v1/auth/totp/enroll", { token });
    // Derive the current code from the base32 secret the server just issued.
    const { fromBase32 } = await import("../src/totp.ts");
    const code = totp(fromBase32(enroll.json.secretBase32 as string));
    const confirm = await call("POST", "/v1/auth/totp/confirm", {
      token,
      body: { challengeId: enroll.json.challengeId, code },
    });
    assert.equal(confirm.status, 200, "TOTP enrolment should succeed");

    db.resetRateLimits();
    const relogin = await call("POST", "/v1/auth/login", { body: { email, password: "account-pw-123" } });
    token = relogin.json.accessToken as string;
    return { token, backupCodes: confirm.json.backupCodes as string[], email };
  }
  return { token, backupCodes: [] as string[], email };
}

describe("health and routing", () => {
  it("serves health", async () => {
    const result = await call("GET", "/v1/health");
    assert.equal(result.status, 200);
    assert.equal(result.json.ok, true);
  });

  it("404s an unknown route", async () => {
    assert.equal((await call("GET", "/v1/nope")).status, 404);
  });

  it("rejects a malformed JSON body", async () => {
    const response = await fetch(`${base}/v1/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{not json",
    });
    assert.equal(response.status, 400);
  });
});

describe("accounts", () => {
  it("registers and logs in", async () => {
    const { token } = await makeUser("alice@example.com");
    assert.ok(token);
  });

  it("gives the same error for a wrong password and an unknown account", async () => {
    const unknown = await call("POST", "/v1/auth/login", {
      body: { email: "nobody@example.com", password: "x" },
    });
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "bob@example.com", password: "right" } });
    const wrong = await call("POST", "/v1/auth/login", {
      body: { email: "bob@example.com", password: "wrong" },
    });
    // Account enumeration must not be possible from the response. Compared field by field rather
    // than whole-body, because every response now carries a unique requestId — which is random and
    // says nothing about the account, but would make a deepEqual fail for the wrong reason.
    assert.equal(unknown.status, wrong.status);
    assert.equal((unknown.json as { error: string }).error, (wrong.json as { error: string }).error);
    assert.deepEqual(Object.keys(unknown.json as object).sort(), Object.keys(wrong.json as object).sort());
  });

  it("requires authentication for protected routes", async () => {
    assert.equal((await call("GET", "/v1/devices")).status, 401);
    assert.equal((await call("GET", "/v1/vaults/vlt_1/keywraps")).status, 401);
  });

  it("rejects a garbage bearer token", async () => {
    assert.equal((await call("GET", "/v1/devices", { token: "not-a-real-token" })).status, 401);
  });
});

describe("refresh token rotation", () => {
  it("rotates tokens and invalidates the old refresh token", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "rot@example.com", password: "pw" } });
    const login = await call("POST", "/v1/auth/login", { body: { email: "rot@example.com", password: "pw" } });
    const firstRefresh = login.json.refreshToken as string;

    const rotated = await call("POST", "/v1/auth/refresh", { body: { refreshToken: firstRefresh } });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.refreshToken, firstRefresh);

    // The new access token works.
    assert.equal((await call("GET", "/v1/devices", { token: rotated.json.accessToken as string })).status, 200);
  });

  it("revokes the whole family when a refresh token is reused", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "reuse@example.com", password: "pw" } });
    const login = await call("POST", "/v1/auth/login", { body: { email: "reuse@example.com", password: "pw" } });
    const stolen = login.json.refreshToken as string;

    const rotated = await call("POST", "/v1/auth/refresh", { body: { refreshToken: stolen } });
    const goodRefresh = rotated.json.refreshToken as string;

    // Replaying the consumed token is the signal that it leaked.
    const replay = await call("POST", "/v1/auth/refresh", { body: { refreshToken: stolen } });
    assert.equal(replay.status, 401);
    assert.match(replay.json.error as unknown as string, /reuse detected/);

    // …and the legitimate chain is torn down too, forcing re-authentication.
    const afterRevoke = await call("POST", "/v1/auth/refresh", { body: { refreshToken: goodRefresh } });
    assert.equal(afterRevoke.status, 401);
  });
});

describe("TOTP MFA", () => {
  it("enrols, verifies, and gates MFA-protected routes", async () => {
    const { token } = await makeUser("mfa@example.com", true);

    // Before verifying the second factor, MFA-gated routes are closed.
    assert.equal((await call("GET", "/v1/vaults/vlt_1/keywraps", { token })).status, 403);

    const user = db.findUserByEmail("mfa@example.com") as { id: string };
    const secret = Buffer.from(db.getUser(user.id).totp_secret as Uint8Array);
    // Enrolment consumed the current window's code, so use the next window — the server accepts
    // +/- one step of drift and the counter has advanced.
    const verify = await call("POST", "/v1/auth/totp/verify", {
      token,
      body: { code: totp(secret, Date.now() + 30_000) },
    });
    assert.equal(verify.status, 200);

    assert.equal((await call("GET", "/v1/vaults/vlt_1/keywraps", { token })).status, 200);
  });

  it("rejects a replayed TOTP code", async () => {
    const { token } = await makeUser("replay@example.com", true);
    const user = db.findUserByEmail("replay@example.com") as { id: string };
    const secret = Buffer.from(db.getUser(user.id).totp_secret as Uint8Array);
    const code = totp(secret, Date.now() + 30_000);

    assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 200);

    db.resetRateLimits();
    const second = await call("POST", "/v1/auth/login", {
      body: { email: "replay@example.com", password: "account-pw-123" },
    });
    const replay = await call("POST", "/v1/auth/totp/verify", {
      token: second.json.accessToken as string,
      body: { code },
    });
    assert.equal(replay.status, 401, "a used code must not be accepted again");
  });

  it("accepts a single-use backup code", async () => {
    const { token, backupCodes } = await makeUser("backup@example.com", true);
    const code = backupCodes[0] as string;

    assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 200);

    db.resetRateLimits();
    const second = await call("POST", "/v1/auth/login", {
      body: { email: "backup@example.com", password: "account-pw-123" },
    });
    const reuse = await call("POST", "/v1/auth/totp/verify", {
      token: second.json.accessToken as string,
      body: { code },
    });
    assert.equal(reuse.status, 401, "backup codes are single use");
  });
});

describe("key wraps", () => {
  it("stores and returns opaque wraps without inspecting them", async () => {
    const { token } = await makeUser("wraps@example.com");
    const wrap = { id: "wrp_1", type: "password", ciphertext: "b64url-opaque", nonce: "abc" };

    assert.equal(
      (await call("PUT", "/v1/vaults/vlt_x/keywraps/wrp_1", { token, body: { wrap } })).status,
      200,
    );
    const listed = await call("GET", "/v1/vaults/vlt_x/keywraps", { token });
    assert.deepEqual(listed.json.keyWraps, [wrap]);
  });

  it("refuses to delete the last unlock method", async () => {
    const { token } = await makeUser("last@example.com");
    await call("PUT", "/v1/vaults/vlt_y/keywraps/only", { token, body: { wrap: { id: "only" } } });

    // Removing the only wrap would make the vault permanently unopenable.
    const attempt = await call("DELETE", "/v1/vaults/vlt_y/keywraps/only", { token });
    assert.equal(attempt.status, 409);

    await call("PUT", "/v1/vaults/vlt_y/keywraps/second", { token, body: { wrap: { id: "second" } } });
    assert.equal((await call("DELETE", "/v1/vaults/vlt_y/keywraps/only", { token })).status, 200);
  });

  it("isolates wraps between users", async () => {
    const alice = await makeUser("iso-a@example.com");
    const mallory = await makeUser("iso-b@example.com");
    await call("PUT", "/v1/vaults/shared-id/keywraps/w", {
      token: alice.token,
      body: { wrap: { secret: "alice-only" } },
    });
    const seen = await call("GET", "/v1/vaults/shared-id/keywraps", { token: mallory.token });
    assert.deepEqual(seen.json.keyWraps, [], "one user must not see another's wraps");
  });
});

describe("device handoff", () => {
  it("relays a blob exactly once", async () => {
    const { token } = await makeUser("handoff@example.com");
    const put = await call("POST", "/v1/devices/handoff", { token, body: { blob: "e2ee-ciphertext" } });
    const id = put.json.handoffId as string;

    const first = await call("GET", `/v1/devices/handoff/${id}`, { token });
    assert.equal(first.json.blob, "e2ee-ciphertext");

    // Single fetch: a relayed key blob must not be replayable.
    assert.equal((await call("GET", `/v1/devices/handoff/${id}`, { token })).status, 404);
  });

  it("does not leak a handoff to another user", async () => {
    const owner = await makeUser("owner@example.com");
    const other = await makeUser("other@example.com");
    const put = await call("POST", "/v1/devices/handoff", { token: owner.token, body: { blob: "secret" } });
    const stolen = await call("GET", `/v1/devices/handoff/${put.json.handoffId}`, { token: other.token });
    assert.equal(stolen.status, 404);
  });
});

describe("rate limiting", () => {
  it("locks out repeated failed logins", async () => {
    db.resetRateLimits();
    await call("POST", "/v1/auth/register", { body: { email: "brute@example.com", password: "pw" } });
    let sawLimit = false;
    for (let i = 0; i < 12; i++) {
      const result = await call("POST", "/v1/auth/login", {
        body: { email: "brute@example.com", password: "wrong" },
      });
      if (result.status === 429) {
        sawLimit = true;
        break;
      }
    }
    assert.ok(sawLimit, "repeated failures must eventually be rate limited");
  });
});
