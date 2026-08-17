import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  DRIVE_FILE_SCOPE,
  GoogleSession,
  ObscuraError,
  buildAuthorizationUrl,
  completeAuthorization,
  createPkceChallenge,
  createState,
  refreshAccessToken,
} from "../src/index.ts";

const CLIENT_ID = "1234.apps.googleusercontent.com";
const REDIRECT = "http://localhost:5173/oauth/callback";

/** A stand-in for Google's token endpoint. */
function fakeTokenEndpoint(
  handler: (body: URLSearchParams) => { status?: number; payload: Record<string, unknown> },
) {
  const calls: URLSearchParams[] = [];
  const impl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = new URLSearchParams(String(init?.body ?? ""));
    calls.push(body);
    const { status = 200, payload } = handler(body);
    return new Response(JSON.stringify(payload), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as unknown as typeof fetch;
  return { impl, calls };
}

describe("PKCE", () => {
  it("derives an S256 challenge from the verifier", async () => {
    const challenge = await createPkceChallenge();
    assert.equal(challenge.method, "S256");
    // RFC 7636 allows 43–128 characters; 96 random bytes lands at the ceiling.
    assert.ok(challenge.verifier.length >= 43 && challenge.verifier.length <= 128);
    assert.notEqual(challenge.challenge, challenge.verifier);
    assert.match(challenge.challenge, /^[A-Za-z0-9_-]+$/, "must be base64url with no padding");
  });

  it("produces a different verifier every time", async () => {
    const a = await createPkceChallenge();
    const b = await createPkceChallenge();
    assert.notEqual(a.verifier, b.verifier);
  });
});

describe("buildAuthorizationUrl", () => {
  it("requests offline access so long imports survive an hour", async () => {
    const url = new URL(
      buildAuthorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: REDIRECT,
        scopes: [DRIVE_FILE_SCOPE],
        challenge: await createPkceChallenge(),
        state: createState(),
      }),
    );
    assert.equal(url.searchParams.get("access_type"), "offline");
    assert.equal(url.searchParams.get("prompt"), "consent");
    assert.equal(url.searchParams.get("response_type"), "code");
    assert.equal(url.searchParams.get("code_challenge_method"), "S256");
  });

  it("never includes a client secret", async () => {
    const url = buildAuthorizationUrl({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT,
      scopes: [DRIVE_FILE_SCOPE],
      challenge: await createPkceChallenge(),
      state: createState(),
    });
    // A secret shipped to a browser is not a secret. This is a public client by construction.
    assert.equal(url.includes("client_secret"), false);
  });

  it("asks only for the non-restricted Drive scope", async () => {
    const url = new URL(
      buildAuthorizationUrl({
        clientId: CLIENT_ID,
        redirectUri: REDIRECT,
        scopes: [DRIVE_FILE_SCOPE],
        challenge: await createPkceChallenge(),
        state: createState(),
      }),
    );
    const scope = url.searchParams.get("scope") ?? "";
    assert.equal(scope, "https://www.googleapis.com/auth/drive.file");
    // `drive` and `drive.readonly` are restricted and trigger an annual CASA assessment.
    assert.equal(scope.includes("auth/drive.readonly"), false);
    assert.equal(/auth\/drive$/.test(scope), false);
  });
});

describe("completeAuthorization", () => {
  it("exchanges the code with the verifier", async () => {
    const fake = fakeTokenEndpoint(() => ({
      payload: { access_token: "at-1", refresh_token: "rt-1", expires_in: 3600, scope: DRIVE_FILE_SCOPE },
    }));
    const state = createState();
    const tokens = await completeAuthorization(
      `${REDIRECT}?code=auth-code&state=${state}`,
      state,
      { clientId: CLIENT_ID, redirectUri: REDIRECT, code: "", verifier: "verifier-1", fetchImpl: fake.impl, now: 0 },
    );

    assert.equal(tokens.accessToken, "at-1");
    assert.equal(tokens.refreshToken, "rt-1");
    assert.equal(fake.calls[0]?.get("code"), "auth-code");
    assert.equal(fake.calls[0]?.get("code_verifier"), "verifier-1");
    assert.equal(fake.calls[0]?.get("grant_type"), "authorization_code");
  });

  it("rejects a mismatched state", async () => {
    // Without this check an attacker can deliver their own authorization code and silently connect
    // the victim's vault to the attacker's Drive.
    await assert.rejects(
      () =>
        completeAuthorization(`${REDIRECT}?code=x&state=attacker`, "ours", {
          clientId: CLIENT_ID,
          redirectUri: REDIRECT,
          code: "",
          verifier: "v",
        }),
      (error: Error) => {
        assert.ok(error instanceof ObscuraError);
        assert.match(error.message, /state did not match/);
        return true;
      },
    );
  });

  it("rejects a missing state outright", async () => {
    await assert.rejects(
      () =>
        completeAuthorization(`${REDIRECT}?code=x`, "ours", {
          clientId: CLIENT_ID,
          redirectUri: REDIRECT,
          code: "",
          verifier: "v",
        }),
      /state did not match/,
    );
  });

  it("reports a cancelled sign-in in plain language", async () => {
    const state = createState();
    await assert.rejects(
      () =>
        completeAuthorization(`${REDIRECT}?error=access_denied&state=${state}`, state, {
          clientId: CLIENT_ID,
          redirectUri: REDIRECT,
          code: "",
          verifier: "v",
        }),
      /cancelled/,
    );
  });

  it("surfaces a token-exchange failure", async () => {
    const fake = fakeTokenEndpoint(() => ({
      status: 400,
      payload: { error: "invalid_grant", error_description: "Bad Request" },
    }));
    const state = createState();
    await assert.rejects(
      () =>
        completeAuthorization(`${REDIRECT}?code=x&state=${state}`, state, {
          clientId: CLIENT_ID,
          redirectUri: REDIRECT,
          code: "",
          verifier: "v",
          fetchImpl: fake.impl,
        }),
      /token exchange failed/,
    );
  });
});

describe("refreshAccessToken", () => {
  it("keeps the existing refresh token when Google does not send a new one", async () => {
    // Google omits refresh_token on refresh. Overwriting it with undefined is the classic bug:
    // everything works until the first refresh, then long-lived access silently disappears.
    const fake = fakeTokenEndpoint(() => ({
      payload: { access_token: "at-2", expires_in: 3600, scope: DRIVE_FILE_SCOPE },
    }));
    const tokens = await refreshAccessToken({
      clientId: CLIENT_ID,
      refreshToken: "rt-original",
      fetchImpl: fake.impl,
      now: 0,
    });
    assert.equal(tokens.accessToken, "at-2");
    assert.equal(tokens.refreshToken, "rt-original");
  });

  it("subtracts a safety margin from the expiry", async () => {
    const fake = fakeTokenEndpoint(() => ({ payload: { access_token: "at", expires_in: 3600 } }));
    const tokens = await refreshAccessToken({
      clientId: CLIENT_ID,
      refreshToken: "rt",
      fetchImpl: fake.impl,
      now: 0,
    });
    // A token that expires mid-request surfaces as an unexplained 401 rather than "time to refresh".
    assert.equal(tokens.expiresAt, 3600_000 - 30_000);
  });

  it("explains a revoked grant rather than echoing invalid_grant", async () => {
    const fake = fakeTokenEndpoint(() => ({ status: 400, payload: { error: "invalid_grant" } }));
    await assert.rejects(
      () => refreshAccessToken({ clientId: CLIENT_ID, refreshToken: "rt", fetchImpl: fake.impl }),
      /revoked or expired/,
    );
  });
});

describe("GoogleSession", () => {
  it("returns the cached token until it expires", async () => {
    let calls = 0;
    const fake = fakeTokenEndpoint(() => {
      calls++;
      return { payload: { access_token: `at-${calls}`, expires_in: 3600 } };
    });
    const session = new GoogleSession(CLIENT_ID, fake.impl);
    session.adopt({ accessToken: "at-0", refreshToken: "rt", expiresAt: 10_000, scopes: [] });

    assert.equal(await session.accessToken(5_000), "at-0");
    assert.equal(calls, 0);
    assert.equal(await session.accessToken(20_000), "at-1");
    assert.equal(calls, 1);
  });

  it("shares one refresh between concurrent callers", async () => {
    let calls = 0;
    const fake = fakeTokenEndpoint(() => {
      calls++;
      return { payload: { access_token: "at-shared", expires_in: 3600 } };
    });
    const session = new GoogleSession(CLIENT_ID, fake.impl);
    session.resume("rt");

    // A burst of uploads at expiry would otherwise fire a dozen refreshes and get the account
    // rate-limited rather than the request.
    const results = await Promise.all([
      session.accessToken(0),
      session.accessToken(0),
      session.accessToken(0),
      session.accessToken(0),
    ]);
    assert.deepEqual(results, ["at-shared", "at-shared", "at-shared", "at-shared"]);
    assert.equal(calls, 1);
  });

  it("reports the refresh token so a caller can persist it, and clears it on disconnect", async () => {
    const session = new GoogleSession(CLIENT_ID);
    const seen: (string | undefined)[] = [];
    session.onPersist = (token) => seen.push(token);

    session.adopt({ accessToken: "at", refreshToken: "rt", expiresAt: Date.now() + 60_000, scopes: [] });
    assert.equal(session.connected, true);
    session.disconnect();
    assert.equal(session.connected, false);
    assert.deepEqual(seen, ["rt", undefined]);
  });

  it("refuses to hand out a token when not connected", async () => {
    await assert.rejects(() => new GoogleSession(CLIENT_ID).accessToken(), /not connected/);
  });

  it("says so when the access token expired and there is nothing to refresh with", async () => {
    const session = new GoogleSession(CLIENT_ID);
    session.adopt({ accessToken: "at", expiresAt: 0, scopes: [] });
    await assert.rejects(() => session.accessToken(1_000), /sign in again/);
  });
});
