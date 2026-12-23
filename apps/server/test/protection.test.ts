/** Two-factor, passkeys, sessions and passwords: what somebody can and cannot do with what they have. */

import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { beforeEach, describe, it } from "node:test";

import { Authenticator, ORIGIN, PASSWORD, nextCode, sampleWrap, startServer } from "./helpers.ts";

const SECOND_ORIGIN = "http://localhost:8787";
const { base, call, config, db, enableTotp, makeUser, register, signIn } = await startServer({
  OBSCURA_ORIGIN: `${ORIGIN},${SECOND_ORIGIN}`,
});

beforeEach(() => db.resetRateLimits());

let accounts = 0;
const newEmail = () => `person-${++accounts}@example.com`;
const eventsOf = async (token: string) =>
  (await call("GET", "/v1/account/audit", { token })).json.entries.map((e: { event: string; outcome: string }) => `${e.event}:${e.outcome}`) as string[];

async function addPasskey(token: string, key: Authenticator, origin = ORIGIN) {
  const begun = await call("POST", "/v1/auth/webauthn/register/options", { token, body: {} });
  if (begun.status !== 200) return begun;
  const { challengeId, options } = begun.json;
  return call("POST", "/v1/auth/webauthn/register/verify", { token, body: { challengeId, response: key.create(options, origin), label: "key" } });
}
async function passkeySignIn(key: Authenticator, origin = ORIGIN, flags?: number) {
  const { challengeId, options } = (await call("POST", "/v1/auth/webauthn/login/options", { body: {} })).json;
  return call("POST", "/v1/auth/webauthn/login/verify", { body: { challengeId, response: key.get(options, origin, flags) } });
}

describe("with the password but not the second factor", () => {
  it("nobody can replace the authenticator, add a passkey, or change or read anything", async () => {
    const owner = await makeUser(newEmail());
    await call("PUT", "/v1/vaults/v/keywraps/w", { token: owner.token, body: { wrap: sampleWrap("w") } });
    const { secret } = await enableTotp(owner.token);

    const { accessToken: token, mfaRequired } = await signIn(owner.email);
    assert.equal(mfaRequired, true);
    for (const [method, path, body] of [
      ["POST", "/v1/auth/totp/enroll", {}],
      ["POST", "/v1/auth/totp/confirm", { challengeId: "x", code: "000000" }],
      ["POST", "/v1/auth/totp/disable", { code: "000000" }],
      ["POST", "/v1/auth/totp/backup-codes", { code: "000000" }],
      ["POST", "/v1/auth/webauthn/register/options", {}],
      ["POST", "/v1/auth/webauthn/register/verify", { challengeId: "x", response: {} }],
      ["POST", "/v1/auth/password", { current: PASSWORD, next: "another-password-1" }],
      ["DELETE", "/v1/auth/sessions", {}],
      ["GET", "/v1/vaults", undefined],
      ["GET", "/v1/vaults/v/keywraps", undefined],
      ["PUT", "/v1/vaults/v/keywraps", { keyWraps: [sampleWrap("w")] }],
      ["DELETE", "/v1/vaults/v/keywraps", {}],
      ["GET", "/v1/account/export", undefined],
      ["DELETE", "/v1/account", { confirm: "DELETE MY ACCOUNT" }],
    ] as const) {
      assert.equal((await call(method, path, { token, body })).status, 403, `${method} ${path}`);
    }
    // The owner's authenticator is the one that still works.
    assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code: nextCode(secret) } })).status, 200);
    assert.equal((await call("GET", "/v1/vaults/v/keywraps", { token })).status, 200);
  });

  it("sessions from before it was switched on are ended, without a false alarm about a stolen token", async () => {
    const owner = await makeUser(newEmail());
    const other = await signIn(owner.email);
    await enableTotp(owner.token);

    assert.equal((await call("GET", "/v1/vaults/v/keywraps", { token: other.accessToken })).status, 401);
    assert.equal((await call("POST", "/v1/auth/refresh", { body: { refreshToken: other.refreshToken } })).status, 401);
    assert.equal((await call("GET", "/v1/account", { token: owner.token })).status, 200, "the one that did it stays");
    const events = await eventsOf(owner.token);
    assert.ok(events.includes("totp.enable:success"));
    assert.ok(!events.some((event) => event.startsWith("auth.refresh_reuse")), events.join());
  });

  it("guessing codes stops after a few, over all sessions and addresses", async () => {
    const owner = await makeUser(newEmail());
    const { secret, backupCodes } = await enableTotp(owner.token);
    const answers: number[] = [];
    for (let i = 0; i < 12; i++) {
      const { accessToken: token } = await signIn(owner.email);
      answers.push((await call("POST", "/v1/auth/totp/verify", { token, body: { code: String(i).padStart(6, "0") } })).status);
    }
    assert.deepEqual(answers, [...Array(8).fill(401), ...Array(4).fill(429)]);
    const { accessToken: token } = await signIn(owner.email);
    for (const code of [nextCode(secret), backupCodes[0]]) {
      const refused = await call("POST", "/v1/auth/totp/verify", { token, body: { code } });
      assert.equal(refused.status, 429, "a right code must not tell itself apart while the limit holds");
      assert.ok(Number(refused.headers.get("retry-after")) > 0);
    }
    assert.equal((await eventsOf(owner.token)).filter((event) => event === "totp.verify:failure").length, 8);
  });
});

describe("two-factor", () => {
  it("survives a typo while it is being set up", async () => {
    const { token } = await makeUser(newEmail());
    const { totp, fromBase32 } = await import("../src/totp.ts");
    const { challengeId, secretBase32 } = (await call("POST", "/v1/auth/totp/enroll", { token })).json;
    const confirm = (code: string) => call("POST", "/v1/auth/totp/confirm", { token, body: { challengeId, code } });
    const right = totp(fromBase32(secretBase32));
    assert.equal((await confirm(right === "000000" ? "000001" : "000000")).status, 400);
    assert.equal((await confirm(right)).status, 200);
    assert.equal((await confirm(right)).status, 400, "and is used up once it has worked");
  });

  it("cannot be confirmed by another account", async () => {
    const [alice, bob] = [await makeUser(newEmail()), await makeUser(newEmail())];
    const { totp, fromBase32 } = await import("../src/totp.ts");
    const { challengeId, secretBase32 } = (await call("POST", "/v1/auth/totp/enroll", { token: alice.token })).json;
    const body = { challengeId, code: totp(fromBase32(secretBase32)) };
    assert.equal((await call("POST", "/v1/auth/totp/confirm", { token: bob.token, body })).status, 400);
    assert.equal((await call("POST", "/v1/auth/totp/confirm", { token: alice.token, body })).status, 200);
  });

  it("takes a backup code the way people type it", async () => {
    const owner = await makeUser(newEmail());
    const { backupCodes } = await enableTotp(owner.token);
    assert.equal(backupCodes.length, 10);
    for (const code of backupCodes) assert.match(code, /^[0-9A-HJKMNP-TV-Z]{4}(-[0-9A-HJKMNP-TV-Z]{4}){3}$/);
    const typed = [
      (code: string) => code.toLowerCase(),
      (code: string) => code.replaceAll("-", ""),
      (code: string) => ` ${code.replaceAll("-", " ")} `,
      (code: string) => code.replaceAll("0", "O").replaceAll("1", "l"),
    ];
    for (const [i, how] of typed.entries()) {
      const { accessToken: token } = await signIn(owner.email);
      const code = how(backupCodes[i] as string);
      assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 200, code);
      assert.equal((await call("POST", "/v1/auth/totp/verify", { token, body: { code } })).status, 401, "single use");
      assert.equal((await call("GET", "/v1/account", { token })).json.backupCodesLeft, 9 - i);
    }
  });

  it("gives new backup codes, and is switched off, only for a code", async () => {
    const owner = await makeUser(newEmail());
    const { secret, backupCodes } = await enableTotp(owner.token);
    const wrong = await call("POST", "/v1/auth/totp/backup-codes", { token: owner.token, body: { code: "nope" } });
    // Not 401: the session is fine, and a client would renew it and send the same wrong code again.
    assert.equal(wrong.status, 400);

    const fresh = await call("POST", "/v1/auth/totp/backup-codes", { token: owner.token, body: { code: nextCode(secret) } });
    assert.equal(fresh.status, 200);
    assert.equal(fresh.json.backupCodes.length, 10);
    const off = (code: unknown) => call("POST", "/v1/auth/totp/disable", { token: owner.token, body: { code } });
    assert.equal((await off(backupCodes[0])).status, 400, "the old codes are void");
    assert.equal((await off(fresh.json.backupCodes[0])).status, 200);

    const account = (await call("GET", "/v1/account", { token: owner.token })).json;
    assert.deepEqual([account.totpEnabled, account.backupCodesLeft], [false, 0]);
    assert.equal((await signIn(owner.email)).mfaRequired, false);
    const events = await eventsOf(owner.token);
    for (const event of ["totp.new_backup_codes:success", "totp.backup_code:success", "totp.disable:success"]) {
      assert.ok(events.includes(event), event);
    }
  });
});

describe("passkeys", () => {
  it("sign in from every address that is configured", async () => {
    const { token, userId } = await makeUser(newEmail());
    const key = new Authenticator();
    assert.equal((await addPasskey(token, key, SECOND_ORIGIN)).status, 200);
    for (const origin of [ORIGIN, SECOND_ORIGIN]) {
      const answer = await passkeySignIn(key, origin);
      assert.equal(answer.status, 200, answer.json.error);
      assert.equal(answer.json.userId, userId);
      assert.equal((await call("GET", "/v1/vaults", { token: answer.json.accessToken })).status, 200);
    }
    const events = await eventsOf(token);
    assert.ok(events.includes("passkey.register:success") && events.includes("passkey.login:success"), events.join());
  });

  it("are refused as the caller's mistake, never as a fault of the server", async () => {
    const { token } = await makeUser(newEmail());
    const key = new Authenticator();
    assert.equal((await addPasskey(token, new Authenticator(), "https://evil.example")).status, 400);
    assert.equal((await addPasskey(token, key)).status, 200);

    assert.equal((await passkeySignIn(new Authenticator())).status, 400, "unknown key");
    assert.equal((await passkeySignIn(key, "https://evil.example")).status, 400, "wrong site");
    assert.equal((await passkeySignIn(key, ORIGIN, 0x01)).status, 400, "not verified");
    key.counter = 40;
    assert.equal((await passkeySignIn(key)).status, 200);
    key.counter = 0;
    assert.equal((await passkeySignIn(key)).status, 400, "counter went backwards");

    const { challengeId, options } = (await call("POST", "/v1/auth/webauthn/login/options", { body: {} })).json;
    key.counter = 50;
    const body = { challengeId, response: key.get(options) };
    assert.equal((await call("POST", "/v1/auth/webauthn/login/verify", { body })).status, 200);
    assert.equal((await call("POST", "/v1/auth/webauthn/login/verify", { body })).status, 400, "replayed");
    for (const junk of [{ challengeId: "x" }, { challengeId: "x", response: null }, { challengeId: "x", response: "text" }]) {
      assert.equal((await call("POST", "/v1/auth/webauthn/login/verify", { body: junk })).status, 400);
    }
  });

  it("cannot be broken by somebody who knows their id", async () => {
    const [alice, mallory] = [await makeUser(newEmail()), await makeUser(newEmail())];
    const key = new Authenticator();
    assert.equal((await addPasskey(alice.token, key)).status, 200);
    assert.equal((await addPasskey(mallory.token, new Authenticator(key.id, 4_000_000_000))).status, 409);
    const answer = await passkeySignIn(key);
    assert.equal(answer.status, 200, answer.json.error);
    assert.equal(answer.json.userId, alice.userId);
  });
});

describe("an account", () => {
  it("is created once, and says so the second time without giving anything away", async () => {
    const email = newEmail();
    const userId = await register(email);
    const again = await call("POST", "/v1/auth/register", { body: { email: ` ${email.toUpperCase()} `, password: "another-password-1" } });
    assert.equal(again.status, 409);
    assert.ok(!JSON.stringify(again.json).includes(userId));
    await signIn(email);
    assert.equal((await call("POST", "/v1/auth/login", { body: { email, password: "another-password-1" } })).status, 401);
  });

  it("needs an address and a password that can be used", async () => {
    for (const body of [
      { email: newEmail() },
      { email: newEmail(), password: "elevenchars" },
      { email: newEmail(), password: "x".repeat(1025) },
      { email: "nobody", password: PASSWORD },
      { email: "a b@example.com", password: PASSWORD },
      { email: `${"x".repeat(250)}@example.com`, password: PASSWORD },
      { password: PASSWORD },
    ]) {
      assert.equal((await call("POST", "/v1/auth/register", { body })).status, 400, JSON.stringify(body).slice(0, 80));
    }
  });

  it("from before there was a minimum length still opens", async () => {
    const email = newEmail();
    await db.createUser(email, "a");
    assert.ok((await signIn(email, "a")).accessToken);
  });

  it("without a password does not block its address for good", async () => {
    const email = newEmail();
    db.db.prepare("INSERT INTO users (id, email, created_at) VALUES (?, ?, ?)").run("usr_empty", email, "2026-09-01T00:00:00.000Z");
    assert.equal((await call("POST", "/v1/auth/login", { body: { email, password: PASSWORD } })).status, 401);
    assert.equal(await register(email), "usr_empty");
    await signIn(email);
    assert.equal((await call("POST", "/v1/auth/register", { body: { email, password: "another-password-1" } })).status, 409);
  });

  it("cannot be told apart from one that does not exist by how long the answer takes", async () => {
    const email = newEmail();
    await register(email);
    const time = async (address: string) => {
      const times: number[] = [];
      for (let i = 0; i < 5; i++) {
        const from = performance.now();
        await call("POST", "/v1/auth/login", { body: { email: address, password: "wrong" } });
        times.push(performance.now() - from);
      }
      return times.sort((a, b) => a - b)[2] as number;
    };
    const [known, unknown] = [await time(email), await time("nobody-at-all@example.com")];
    assert.ok(unknown > known / 3, `known ${known} ms, unknown ${unknown} ms`);
  });

  it("cannot be created where registration is closed, and the console is told", async () => {
    config.registration = "closed";
    try {
      assert.equal((await call("POST", "/v1/auth/register", { body: { email: newEmail(), password: PASSWORD } })).status, 403);
      assert.deepEqual((await call("GET", "/v1/config")).json, { googleClientId: null, registration: "closed" });
    } finally {
      config.registration = "open";
    }
    assert.deepEqual((await call("GET", "/v1/config")).json, { googleClientId: null, registration: "open" });
  });
});

describe("changing the password", () => {
  it("asks for the current one, ends every other session and keeps this one", async () => {
    const owner = await makeUser(newEmail());
    const other = await signIn(owner.email);
    const change = (current: string, next: string) =>
      call("POST", "/v1/auth/password", { token: owner.token, body: { current, next } });

    assert.equal((await change("wrong", "another-password-1")).status, 400);
    assert.equal((await change(PASSWORD, "short")).status, 400);
    assert.equal((await call("GET", "/v1/account", { token: other.accessToken })).status, 200);
    await signIn(owner.email);

    const changed = await change(PASSWORD, "another-password-1");
    assert.equal(changed.status, 200, changed.json.error);
    assert.equal(changed.json.otherSessionsEnded, 2);
    assert.equal((await call("GET", "/v1/account", { token: other.accessToken })).status, 401);
    assert.equal((await call("GET", "/v1/account", { token: owner.token })).status, 200);
    assert.equal((await call("POST", "/v1/auth/login", { body: { email: owner.email, password: PASSWORD } })).status, 401);
    await signIn(owner.email, "another-password-1");
    const events = await eventsOf(owner.token);
    assert.ok(events.includes("auth.password_change:success") && events.includes("auth.password_change:failure"));
  });

  it("does not let an open browser be used for guessing", async () => {
    const owner = await makeUser(newEmail());
    const answers: number[] = [];
    for (let i = 0; i < 10; i++) {
      answers.push((await call("POST", "/v1/auth/password", { token: owner.token, body: { current: `guess ${i}`, next: "another-password-1" } })).status);
    }
    assert.deepEqual(answers, [...Array(8).fill(400), 429, 429]);
  });
});

describe("sessions", () => {
  it("are listed so that people can recognise them, and not one per renewal", async () => {
    const owner = await makeUser(newEmail());
    const chrome = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36";
    const signedIn = await call("POST", "/v1/auth/login", { body: { email: owner.email, password: PASSWORD }, headers: { "user-agent": chrome } });
    const before = (await call("GET", "/v1/auth/sessions", { token: owner.token })).json.sessions as Array<Record<string, unknown>>;
    assert.equal(before.length, 2);
    const other = before.find((session) => !session.current)!;
    assert.equal(other.agent, "Chrome on Windows");
    assert.equal(other.clientHint, "127.0.0.0/24");

    let { refreshToken } = signedIn.json;
    for (let i = 0; i < 3; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      const renewed = await call("POST", "/v1/auth/refresh", { body: { refreshToken }, headers: { "user-agent": chrome } });
      refreshToken = renewed.json.refreshToken;
    }
    const after = (await call("GET", "/v1/auth/sessions", { token: owner.token })).json.sessions as Array<Record<string, unknown>>;
    assert.equal(after.length, 2);
    const renewed = after.find((session) => !session.current)!;
    assert.equal(renewed.signedInAt, other.signedInAt);
    assert.ok(String(renewed.lastUsedAt) > String(other.lastUsedAt));
    assert.ok(!JSON.stringify(after).includes(refreshToken));
  });

  it("can be ended one by one or all but this one, by their owner only", async () => {
    const [owner, mallory] = [await makeUser(newEmail()), await makeUser(newEmail())];
    const [a, b, c] = [await signIn(owner.email), await signIn(owner.email), await signIn(owner.email)];
    const list = async () => (await call("GET", "/v1/auth/sessions", { token: owner.token })).json.sessions as Array<{ id: string; current: boolean }>;
    const works = async (token: string) => (await call("GET", "/v1/account", { token })).status === 200;

    const ids = await list();
    const newest = ids.find((session) => !session.current)!.id;
    assert.equal((await call("DELETE", `/v1/auth/sessions/${newest}`, { token: mallory.token })).status, 404);
    assert.equal(await works(c!.accessToken), true);
    assert.equal((await call("DELETE", `/v1/auth/sessions/${newest}`, { token: owner.token })).status, 200);
    assert.equal(await works(c!.accessToken), false);
    assert.equal((await call("DELETE", `/v1/auth/sessions/${newest}`, { token: owner.token })).status, 404);

    assert.equal((await call("DELETE", "/v1/auth/sessions", { token: owner.token })).json.ended, 2);
    assert.deepEqual([await works(a!.accessToken), await works(b!.accessToken), await works(owner.token), await works(mallory.token)], [false, false, true, true]);
    assert.equal((await list()).length, 1);
    assert.ok(!(await eventsOf(owner.token)).some((event) => event.startsWith("auth.refresh_reuse")));
  });

  it("end when signing out, and the token that is left over raises no alarm", async () => {
    const owner = await makeUser(newEmail());
    assert.equal((await call("POST", "/v1/auth/logout", { token: owner.token, body: {} })).status, 200);
    assert.equal((await call("POST", "/v1/auth/refresh", { body: { refreshToken: owner.refreshToken } })).status, 401);
    const { accessToken } = await signIn(owner.email);
    const events = await eventsOf(accessToken);
    assert.ok(events.includes("auth.logout:success"));
    assert.ok(!events.some((event) => event.startsWith("auth.refresh_reuse")));
  });
});

describe("limits", () => {
  const wrong = (email: string, headers?: Record<string, string>) =>
    call("POST", "/v1/auth/login", { body: { email, password: "wrong" }, headers });

  it("stop guessing at one account, and leave the others alone", async () => {
    const [target, bystander] = [await makeUser(newEmail()), await makeUser(newEmail())];
    const answers: number[] = [];
    for (let i = 0; i < 80; i++) answers.push((await wrong(target.email)).status);
    assert.deepEqual(answers, [...Array(8).fill(401), ...Array(72).fill(429)]);
    const refused = await call("POST", "/v1/auth/login", { body: { email: target.email, password: PASSWORD } });
    assert.equal(refused.status, 429);
    assert.match(refused.json.error, /Try again in 15 minutes/);
    await signIn(bystander.email);
  });

  it("do not let many guesses through at once", async () => {
    const { email } = await makeUser(newEmail());
    const answers = await Promise.all(Array.from({ length: 40 }, () => wrong(email)));
    assert.equal(answers.filter((answer) => answer.status === 401).length, 8);
    assert.equal(answers.filter((answer) => answer.status === 429).length, 32);
  });

  it("do not count people who get it right", async () => {
    const { email } = await makeUser(newEmail());
    for (let i = 0; i < 70; i++) await signIn(email);
  });

  it("stop a flood from one address over many accounts", async () => {
    let refused = 0;
    for (let i = 0; i < 65; i++) refused += (await wrong(`flood-${i}@example.com`)).status === 429 ? 1 : 0;
    assert.equal(refused, 5);
  });

  it("follow the address the proxy saw, whatever the visitor claims", async () => {
    config.trustedProxies = 1;
    try {
      const { email } = await makeUser(newEmail());
      const from = (address: string, i: number) => ({ "x-forwarded-for": `10.9.8.${i}, ${address}` });
      for (let i = 0; i < 60; i++) await wrong(`forged-${i}@example.com`, from("203.0.113.7", i));
      assert.equal((await wrong(email, from("203.0.113.7", 200))).status, 429, "a made-up first entry must not help");
      assert.equal((await wrong(email, from("203.0.113.8", 200))).status, 401, "another visitor is not affected");
    } finally {
      config.trustedProxies = 0;
    }
  });

  it("keep other requests moving while passwords are being checked", async () => {
    const guesses = Array.from({ length: 40 }, (_, i) => wrong(`slow-${i}@example.com`));
    let slowest = 0;
    for (let i = 0; i < 10; i++) {
      const from = performance.now();
      assert.equal((await fetch(`${base}/v1/health`)).status, 200);
      slowest = Math.max(slowest, performance.now() - from);
    }
    await Promise.all(guesses);
    assert.ok(slowest < 1000, `a health check took ${slowest} ms`);
  });
});

describe("what the server says about itself", () => {
  it("is the version in its package", async () => {
    const { version } = (await import("../package.json", { with: { type: "json" } })).default;
    assert.equal((await call("GET", "/v1/health")).json.version, version);
  });

  it("asks for JSON objects and nothing else", async () => {
    for (const body of ["null", "[]", '"text"', "7", "{"]) {
      const response = await fetch(`${base}/v1/auth/login`, { method: "POST", body });
      assert.equal(response.status, 400, body);
    }
    assert.equal((await call("GET", "/v1/vaults/%zz/keywraps", { token: (await makeUser(newEmail())).token })).status, 400);
    const id = randomBytes(300).toString("hex");
    const { token } = await makeUser(newEmail());
    assert.equal((await call("PUT", `/v1/vaults/${id}/keywraps/w`, { token, body: { wrap: sampleWrap("w") } })).status, 400);
  });
});
