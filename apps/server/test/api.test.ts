import assert from "node:assert/strict";
import { beforeEach, describe, it } from "node:test";

import { nextCode, sampleWrap, startServer } from "./helpers.ts";

const { base, call, db, enableTotp, makeUser, register, signIn } = await startServer();

// The limits are tight and every test comes from the same address. limits.test.ts is the one about them.
beforeEach(() => db.resetRateLimits());

/** An account with two-factor, and a session that has passed only the password so far. */
async function makeTotpUser(email: string) {
  const { token } = await makeUser(email);
  const { secret, backupCodes } = await enableTotp(token);
  return { token: (await signIn(email)).accessToken, secret, backupCodes, email };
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
    await register("bob@example.com");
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
    const { refreshToken: firstRefresh } = await makeUser("rot@example.com");

    const rotated = await call("POST", "/v1/auth/refresh", { body: { refreshToken: firstRefresh } });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.json.refreshToken, firstRefresh);

    // The new access token works.
    assert.equal((await call("GET", "/v1/devices", { token: rotated.json.accessToken as string })).status, 200);
  });

  it("revokes the whole family when a refresh token is reused", async () => {
    const { refreshToken: stolen } = await makeUser("reuse@example.com");

    const rotated = await call("POST", "/v1/auth/refresh", { body: { refreshToken: stolen } });
    const goodRefresh = rotated.json.refreshToken as string;

    // Replaying the consumed token is the signal that it leaked.
    const replay = await call("POST", "/v1/auth/refresh", { body: { refreshToken: stolen } });
    assert.equal(replay.status, 401);
    assert.match(replay.json.error, /used from two places/);

    // …and the legitimate chain is torn down too, forcing re-authentication.
    const afterRevoke = await call("POST", "/v1/auth/refresh", { body: { refreshToken: goodRefresh } });
    assert.equal(afterRevoke.status, 401);
  });
});

describe("TOTP MFA", () => {
  it("enrols, verifies, and gates MFA-protected routes", async () => {
    const { token, secret } = await makeTotpUser("mfa@example.com");

    // Before verifying the second factor, MFA-gated routes are closed.
    assert.equal((await call("GET", "/v1/vaults/vlt_1/keywraps", { token })).status, 403);

    const verify = await call("POST", "/v1/auth/totp/verify", { token, body: { code: nextCode(secret) } });
    assert.equal(verify.status, 200);

    assert.equal((await call("GET", "/v1/vaults/vlt_1/keywraps", { token })).status, 200);
  });

  it("rejects a replayed TOTP code", async () => {
    const { token, secret } = await makeTotpUser("replay@example.com");
    const code = nextCode(secret);

    assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 200);

    const second = await signIn("replay@example.com");
    const replay = await call("POST", "/v1/auth/totp/verify", { token: second.accessToken, body: { code } });
    assert.equal(replay.status, 401, "a used code must not be accepted again");
  });

  it("accepts a single-use backup code", async () => {
    const { token, backupCodes } = await makeTotpUser("backup@example.com");
    const code = backupCodes[0] as string;

    assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 200);

    const second = await signIn("backup@example.com");
    const reuse = await call("POST", "/v1/auth/totp/verify", { token: second.accessToken, body: { code } });
    assert.equal(reuse.status, 401, "backup codes are single use");
  });
});

describe("key wraps", () => {
  it("gives wraps back exactly as it got them", async () => {
    const { token } = await makeUser("wraps@example.com");
    const wrap = sampleWrap("wrp_1", { type: "of a later version", extra: { kept: true } });

    assert.equal(
      (await call("PUT", "/v1/vaults/vlt_x/keywraps/wrp_1", { token, body: { wrap } })).status,
      200,
    );
    const listed = await call("GET", "/v1/vaults/vlt_x/keywraps", { token });
    assert.deepEqual(listed.json.keyWraps, [wrap]);
  });

  it("takes every wrap that the crypto core writes", async () => {
    const { token } = await makeUser("real-wraps@example.com");
    // By address and not by name: the server does not depend on this package, only this test does.
    const core = await import(new URL("../../../packages/crypto-core/src/index.ts", import.meta.url).href);
    const { vault } = await core.Vault.create(new core.MemoryBackend(), "vault password", { argon2: { m: 1024, t: 1, p: 1 } });
    await vault.addPasskey(new Uint8Array(32), "credential", "Security key");
    const { vaultId, keyWraps } = vault.manifest;
    assert.deepEqual(keyWraps.map((wrap: { type: string }) => wrap.type), ["password", "recovery", "passkey"]);
    const stored = await call("PUT", `/v1/vaults/${vaultId}/keywraps`, { token, body: { keyWraps } });
    assert.equal(stored.status, 200, stored.json.error);
    assert.deepEqual((await call("GET", `/v1/vaults/${vaultId}/keywraps`, { token })).json.keyWraps, keyWraps);
    assert.deepEqual((await call("GET", "/v1/vaults", { token })).json.vaults.map((v: { vaultId: string }) => v.vaultId), [vaultId]);
  });

  it("refuses what is not a wrap, above all a bare key", async () => {
    const { token } = await makeUser("not-wraps@example.com");
    for (const wrap of [
      undefined,
      null,
      "text",
      [],
      { masterKey: "plain" },
      { ...sampleWrap(), masterKey: "x".repeat(5000) },
      { ...sampleWrap(), ciphertext: Buffer.alloc(64).toString("base64url") },
      { ...sampleWrap(), ciphertext: undefined },
      { ...sampleWrap(), nonce: "short" },
      { ...sampleWrap(), kdf: undefined },
      { ...sampleWrap(), type: 7 },
      sampleWrap("another"),
    ]) {
      const answer = await call("PUT", "/v1/vaults/vlt_x/keywraps/wrp_1", { token, body: { wrap } });
      assert.equal(answer.status, 400, JSON.stringify(wrap)?.slice(0, 80));
    }
    assert.deepEqual((await call("GET", "/v1/vaults/vlt_x/keywraps", { token })).json.keyWraps, []);
  });

  it("replaces a vault's wraps as a whole, so that a revoked one is gone here too", async () => {
    const { token } = await makeUser("replace@example.com");
    const put = (keyWraps: unknown) => call("PUT", "/v1/vaults/vlt_r/keywraps", { token, body: { keyWraps } });
    const ids = async () =>
      (await call("GET", "/v1/vaults/vlt_r/keywraps", { token })).json.keyWraps.map((wrap: { id: string }) => wrap.id).sort();

    assert.equal((await put([sampleWrap("old"), sampleWrap("phrase")])).status, 200);
    assert.equal((await put([sampleWrap("new"), sampleWrap("phrase")])).status, 200);
    assert.deepEqual(await ids(), ["new", "phrase"]);

    for (const refused of [undefined, [], "x", [sampleWrap("a"), {}], [sampleWrap("a"), sampleWrap("a")], Array.from({ length: 33 }, (_, i) => sampleWrap(`${i}`))]) {
      assert.equal((await put(refused)).status, 400);
    }
    assert.deepEqual(await ids(), ["new", "phrase"], "a refused list must leave the old one alone");

    assert.equal((await call("DELETE", "/v1/vaults/vlt_r/keywraps", { token })).status, 200);
    assert.deepEqual(await ids(), []);
    assert.equal((await call("DELETE", "/v1/vaults/vlt_r/keywraps", { token })).status, 404);
  });

  it("has a limit to how much one account can store", async () => {
    const { token, userId } = await makeUser("quota@example.com");
    for (let v = 0; v < 31; v++) {
      db.replaceKeyWraps(userId, `vlt_${v}`, Array.from({ length: 32 }, (_, i) => sampleWrap(`${i}`)));
    }
    const wraps = (n: number) => ({ keyWraps: Array.from({ length: n }, (_, i) => sampleWrap(`${i}`)) });
    assert.equal((await call("PUT", "/v1/vaults/vlt_more/keywraps", { token, body: wraps(9) })).status, 409);
    assert.equal((await call("PUT", "/v1/vaults/vlt_more/keywraps", { token, body: wraps(8) })).status, 200);
    assert.equal((await call("PUT", "/v1/vaults/vlt_more/keywraps/w", { token, body: { wrap: sampleWrap("w") } })).status, 409);
    // Replacing something that is there already is always possible.
    assert.equal((await call("PUT", "/v1/vaults/vlt_more/keywraps/0", { token, body: { wrap: sampleWrap("0") } })).status, 200);
    assert.equal((await call("PUT", "/v1/vaults/vlt_0/keywraps", { token, body: wraps(32) })).status, 200);
  });

  it("refuses to delete the last unlock method", async () => {
    const { token } = await makeUser("last@example.com");
    await call("PUT", "/v1/vaults/vlt_y/keywraps/only", { token, body: { wrap: sampleWrap("only") } });

    // Removing the only wrap would make the vault permanently unopenable.
    const attempt = await call("DELETE", "/v1/vaults/vlt_y/keywraps/only", { token });
    assert.equal(attempt.status, 409);

    await call("PUT", "/v1/vaults/vlt_y/keywraps/second", { token, body: { wrap: sampleWrap("second") } });
    assert.equal((await call("DELETE", "/v1/vaults/vlt_y/keywraps/nope", { token })).status, 404);
    assert.equal((await call("DELETE", "/v1/vaults/vlt_y/keywraps/only", { token })).status, 200);
  });

  it("isolates wraps between users", async () => {
    const alice = await makeUser("iso-a@example.com");
    const mallory = await makeUser("iso-b@example.com");
    await call("PUT", "/v1/vaults/shared-id/keywraps/w", {
      token: alice.token,
      body: { wrap: sampleWrap("w") },
    });
    const seen = await call("GET", "/v1/vaults/shared-id/keywraps", { token: mallory.token });
    assert.deepEqual(seen.json.keyWraps, [], "one user must not see another's wraps");
    assert.deepEqual((await call("GET", "/v1/vaults", { token: mallory.token })).json.vaults, []);
    assert.equal((await call("DELETE", "/v1/vaults/shared-id/keywraps", { token: mallory.token })).status, 404);
    assert.equal((await call("GET", "/v1/vaults/shared-id/keywraps", { token: alice.token })).json.keyWraps.length, 1);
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
