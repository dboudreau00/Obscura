/** Settings and addresses: everything the server decides before it looks at a single request body. */

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import { ConfigError, readConfig } from "../src/config.ts";
import { addressBucket, coarseAddress, describeAgent, forwardedAddress, plainAddress } from "../src/http.ts";

const problemsOf = (env: Record<string, string>): string[] => {
  try {
    readConfig(env);
    return [];
  } catch (error) {
    assert.ok(error instanceof ConfigError);
    return error.problems;
  }
};

describe("settings", () => {
  it("work without any, for a look around on this computer", () => {
    const config = readConfig({});
    assert.deepEqual(config.origins, ["http://localhost:5173"]);
    assert.equal(config.rpId, "localhost");
    assert.equal(config.registration, "open");
    assert.equal(config.trustedProxies, 0);
    assert.deepEqual([config.googleClientId, config.metricsToken, config.secretKey], [null, null, null]);
    assert.match(config.warnings.join(), /gone when this process ends/);
    assert.deepEqual(readConfig({ OBSCURA_DB: ":memory:" }).warnings, [], "asked for, so nobody needs to be told");
  });

  it("treat an empty value as not set, which is how compose passes one", () => {
    const names = ["OBSCURA_ORIGIN", "OBSCURA_RP_ID", "OBSCURA_BEHIND_TLS", "OBSCURA_TRUST_PROXY", "OBSCURA_REGISTRATION", "OBSCURA_GOOGLE_CLIENT_ID", "OBSCURA_METRICS_TOKEN", "OBSCURA_SECRET_KEY", "OBSCURA_LOG_LEVEL", "PORT"];
    assert.deepEqual(readConfig(Object.fromEntries(names.map((name) => [name, ""]))), readConfig({}));
  });

  it("take the passkey host from the address, unless told otherwise", () => {
    assert.equal(readConfig({ OBSCURA_ORIGIN: "https://vault.example.com" }).rpId, "vault.example.com");
    const two = readConfig({ OBSCURA_ORIGIN: "https://vault.example.com, https://old.example.com/", OBSCURA_RP_ID: "example.com" });
    assert.deepEqual(two.origins, ["https://vault.example.com", "https://old.example.com"]);
    assert.equal(two.rpId, "example.com");
  });

  it("are refused when they contradict each other, all problems at once", () => {
    const problems = problemsOf({
      OBSCURA_ORIGIN: "http://vault.example.com",
      OBSCURA_RP_ID: "localhost",
      OBSCURA_BEHIND_TLS: "1",
      OBSCURA_TRUST_PROXY: "yes",
      OBSCURA_REGISTRATION: "close",
    });
    assert.equal(problems.length, 4, problems.join("\n"));
    assert.match(problems.join("\n"), /Passkeys would never work there/);
    assert.match(problems.join("\n"), /Behind TLS the address starts with https/);
    assert.match(problems.join("\n"), /OBSCURA_TRUST_PROXY is "yes"/);
    assert.match(problems.join("\n"), /OBSCURA_REGISTRATION is "close"/);
  });

  it("are refused one by one when they cannot work", () => {
    for (const [env, words] of [
      [{ OBSCURA_ORIGIN: "*" }, /OBSCURA_ORIGIN has "\*"/],
      [{ OBSCURA_ORIGIN: "vault.example.com" }, /OBSCURA_ORIGIN has/],
      [{ OBSCURA_ORIGIN: "https://vault.example.com/app" }, /nothing after it/],
      [{ OBSCURA_ORIGIN: "https://evilexample.com", OBSCURA_RP_ID: "example.com" }, /never work there/],
      [{ OBSCURA_ORIGIN: "," }, /names no address/],
      [{ OBSCURA_STATIC_DIR: join(tmpdir(), "obscura-not-there") }, /npm run build/],
      [{ OBSCURA_GOOGLE_CLIENT_ID: "GOCSPX-a-secret" }, /apps\.googleusercontent\.com/],
      [{ OBSCURA_SECRET_KEY: "short" }, /openssl rand/],
      [{ OBSCURA_LOG_LEVEL: "loud" }, /debug, info, warn, error/],
      [{ OBSCURA_TRUST_PROXY: "-1" }, /from 0 to 10/],
      [{ PORT: "80a" }, /PORT is "80a"/],
    ] as const) {
      assert.match(problemsOf(env as unknown as Record<string, string>).join("\n"), words, JSON.stringify(env));
    }
  });

  it("warn about what works but was hardly meant", () => {
    const db = { OBSCURA_DB: "x.sqlite" };
    const tls = readConfig({ ...db, OBSCURA_ORIGIN: "https://vault.example.com", OBSCURA_BEHIND_TLS: "1" });
    assert.match(tls.warnings.join(), /shares one rate limit/);
    const plain = readConfig({ ...db, OBSCURA_ORIGIN: "http://nas.example.com:8787" });
    assert.match(plain.warnings.join(), /is not encrypted/);
    const good = readConfig({ ...db, OBSCURA_ORIGIN: "https://vault.example.com", OBSCURA_BEHIND_TLS: "1", OBSCURA_TRUST_PROXY: "1" });
    assert.deepEqual(good.warnings, []);
    assert.deepEqual(readConfig({ ...db, OBSCURA_ORIGIN: "http://localhost:8787" }).warnings, []);
  });

  it("accept a built console and a client id", () => {
    const dir = mkdtempSync(join(tmpdir(), "obscura-config-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html>");
      const config = readConfig({ OBSCURA_STATIC_DIR: dir, OBSCURA_GOOGLE_CLIENT_ID: "123-abc.apps.googleusercontent.com" });
      assert.equal(config.staticDir, dir);
      assert.equal(config.googleClientId, "123-abc.apps.googleusercontent.com");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the visitor's address", () => {
  it("is the last entry a trusted proxy vouches for, never the one the visitor sent", () => {
    const header = "6.6.6.6, 203.0.113.7, 10.0.0.2";
    assert.equal(forwardedAddress(header, 0), null);
    assert.equal(forwardedAddress(header, 1), "10.0.0.2");
    assert.equal(forwardedAddress(header, 2), "203.0.113.7");
    assert.equal(forwardedAddress(["6.6.6.6", "203.0.113.7"], 1), "203.0.113.7");
    assert.equal(forwardedAddress("203.0.113.7", 2), null, "fewer entries than proxies: something is configured wrong");
    assert.equal(forwardedAddress(undefined, 1), null);
    for (const junk of ["", ",", "unknown", "<script>", "1.2.3.4:80", "a".repeat(5000)]) {
      assert.equal(forwardedAddress(junk, 1), null, junk.slice(0, 20));
    }
  });

  it("is one address, however it is written", () => {
    assert.equal(plainAddress("::ffff:203.0.113.7"), "203.0.113.7");
    assert.equal(plainAddress("::FFFF:203.0.113.7"), "203.0.113.7");
    assert.equal(plainAddress("fe80::1%eth0"), "fe80::1");
  });

  it("counts as a whole IPv6 network for the limits", () => {
    assert.equal(addressBucket("203.0.113.7"), "203.0.113.7");
    assert.equal(addressBucket("2001:db8:1:2:3:4:5:6"), addressBucket("2001:db8:1:2::9"));
    assert.notEqual(addressBucket("2001:db8:1:2::9"), addressBucket("2001:db8:1:3::9"));
    assert.notEqual(addressBucket("2001:db8::1"), addressBucket("2001:db8:0:1::1"));
  });

  it("is stored as a network", () => {
    assert.equal(coarseAddress("::ffff:172.21.0.1"), "172.21.0.0/24");
    assert.equal(coarseAddress("203.0.113.7"), "203.0.113.0/24");
    assert.equal(coarseAddress("2001:db8::1"), "2001:db8:0::/48");
    assert.equal(coarseAddress("2001:db8:1:2:3:4:5:6"), "2001:db8:1::/48");
    assert.deepEqual(["127.0.0.1", "::1", "::ffff:127.0.0.1"].map(coarseAddress), Array(3).fill("localhost"));
    assert.equal(coarseAddress("unknown"), null);
    assert.equal(coarseAddress(undefined), null);
  });
});

describe("a browser's description of itself", () => {
  it("is cut down to two words", () => {
    for (const [agent, words] of [
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36", "Chrome on Windows"],
      ["Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36 Edg/143.0.0.0", "Edge on Windows"],
      ["Mozilla/5.0 (X11; Linux x86_64; rv:146.0) Gecko/20100101 Firefox/146.0", "Firefox on Linux"],
      ["Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15", "Safari on macOS"],
      ["Mozilla/5.0 (iPhone; CPU iPhone OS 26_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Mobile/15E148 Safari/604.1", "Safari on iPhone"],
      ["Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36", "Chrome on Android"],
      ["curl/8.9.1", null],
      ["", null],
    ] as const) {
      assert.equal(describeAgent(agent), words);
    }
  });
});
