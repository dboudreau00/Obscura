/**
 * Parser fuzzing.
 *
 * The property under test is narrow and absolute: **hostile input may cause a throw and nothing
 * else.** No hang, no unbounded allocation, no `TypeError` leaking out of an internal, and above all
 * no silent success producing plaintext that was never written.
 *
 * This matters because two of these parsers read attacker-controllable bytes. The vault manifest is
 * plaintext JSON in the user's Drive folder — anyone who can write there can edit it. A Takeout zip
 * arrives from outside entirely. The content header is authenticated, so a forged one cannot
 * decrypt, but it can still be *malformed*, and malformed is what crashes parsers.
 *
 * Deterministic PRNG: a fuzz failure nobody can reproduce is a fuzz failure nobody fixes.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  FormatError,
  IntegrityError,
  MasterKey,
  MemoryBackend,
  ObscuraError,
  Vault,
  ZipReader,
  bytesSource,
  decryptContent,
  encryptContent,
  parseHeader,
  parseManifest,
  parseSidecar,
  utf8,
} from "../src/index.ts";
import { buildZip } from "./zip-fixture.ts";

const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };
const VAULT_ID = "vlt_fuzz";

/** xorshift32 — tiny, seeded, and identical on every machine. */
function prng(seed: number): () => number {
  let state = seed || 1;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x100000000;
  };
}

function randomBytesFrom(random: () => number, length: number): Uint8Array {
  const out = new Uint8Array(length);
  for (let i = 0; i < length; i++) out[i] = Math.floor(random() * 256);
  return out;
}

/**
 * Assert the call throws something we chose to throw.
 *
 * A `RangeError` from an oversized allocation or a `TypeError` from reading a field off undefined
 * both count as failures here — they mean an unvalidated value reached code that assumed it was
 * well-formed.
 */
function throwsCleanly(label: string, fn: () => unknown): void {
  try {
    fn();
  } catch (error) {
    assert.ok(
      error instanceof ObscuraError,
      `${label}: expected an ObscuraError, got ${error instanceof Error ? `${error.name}: ${error.message}` : String(error)}`,
    );
    return;
  }
  assert.fail(`${label}: expected a throw, but the parser accepted the input`);
}

describe("fuzz: content header", () => {
  const encKey = MasterKey.generate().encKey;

  it("rejects random bytes without leaking an internal error type", () => {
    const random = prng(0xc0ffee);
    for (let i = 0; i < 500; i++) {
      const length = Math.floor(random() * 300);
      throwsCleanly(`random header #${i}`, () =>
        parseHeader(encKey, VAULT_ID, randomBytesFrom(random, length)),
      );
    }
  });

  it("rejects every single-byte mutation of a real ciphertext", () => {
    const original = encryptContent(encKey, VAULT_ID, utf8("the quick brown fox"), 1024);
    const random = prng(0x5eed);

    for (let i = 0; i < 400; i++) {
      const corrupted = original.slice();
      const position = Math.floor(random() * corrupted.length);
      corrupted[position] = (corrupted[position]! ^ (1 << Math.floor(random() * 8))) & 0xff;
      if (corrupted[position] === original[position]) continue;

      // The point: not "it throws" but "it never returns the wrong plaintext".
      let result: Uint8Array | null = null;
      try {
        result = decryptContent(encKey, VAULT_ID, corrupted);
      } catch (error) {
        assert.ok(
          error instanceof FormatError || error instanceof IntegrityError,
          `bit flip at ${position} threw ${String(error)}`,
        );
      }
      if (result !== null) {
        assert.deepEqual(result, utf8("the quick brown fox"), `bit flip at ${position} changed the plaintext`);
      }
    }
  });

  it("rejects truncation at every length", () => {
    const original = encryptContent(encKey, VAULT_ID, utf8("x".repeat(3000)), 1024);
    for (let length = 0; length < original.length; length++) {
      throwsCleanly(`truncated to ${length}`, () =>
        decryptContent(encKey, VAULT_ID, original.subarray(0, length)),
      );
    }
  });

  it("rejects extension past the authenticated size", () => {
    const original = encryptContent(encKey, VAULT_ID, utf8("hello"), 1024);
    const extended = new Uint8Array(original.length + 16);
    extended.set(original);
    throwsCleanly("extended ciphertext", () => decryptContent(encKey, VAULT_ID, extended));
  });
});

describe("fuzz: vault manifest", () => {
  const wellFormed = {
    format: "OBSCURA-1",
    version: 1,
    vaultId: "vlt_test",
    createdAt: "2026-01-01T00:00:00.000Z",
    content: { chunkSize: 262144 },
    keyWraps: [
      { id: "kw_1", type: "password", label: "password", kdf: { alg: "argon2id", m: 1024, t: 1, p: 1, salt: "AAAA" }, nonce: "AAAA", ciphertext: "AAAA", createdAt: "2026-01-01T00:00:00.000Z" },
    ],
  };

  it("accepts the real thing", () => {
    assert.equal(parseManifest(utf8(JSON.stringify(wellFormed))).vaultId, "vlt_test");
  });

  it("rejects structurally broken manifests one field at a time", () => {
    const mutations: [string, unknown][] = [
      ["format", "CRYPTOMATOR"],
      ["version", "1"],
      ["version", 0],
      ["vaultId", 42],
      ["vaultId", ""],
      ["vaultId", "x".repeat(1000)],
      ["keyWraps", []],
      ["keyWraps", "not-an-array"],
      ["keyWraps", [null]],
      ["keyWraps", [{ id: "kw", type: "password" }]],
      ["content", {}],
      ["content", { chunkSize: 0 }],
      ["content", { chunkSize: -262144 }],
      ["content", { chunkSize: 1.5 }],
      // 2 GiB: the allocation that kills the tab before any error surfaces.
      ["content", { chunkSize: 2 ** 31 }],
      ["content", { chunkSize: "262144" }],
      ["content", null],
    ];

    for (const [key, value] of mutations) {
      const manifest = { ...wellFormed, [key]: value };
      throwsCleanly(`${key}=${JSON.stringify(value)}`, () => parseManifest(utf8(JSON.stringify(manifest))));
    }
  });

  it("rejects non-JSON, non-object, and non-UTF-8 input", () => {
    throwsCleanly("truncated json", () => parseManifest(utf8('{"format":"OBSCURA-1"')));
    throwsCleanly("array", () => parseManifest(utf8("[]")));
    throwsCleanly("bare string", () => parseManifest(utf8('"OBSCURA-1"')));
    throwsCleanly("null", () => parseManifest(utf8("null")));
    throwsCleanly("empty", () => parseManifest(new Uint8Array(0)));
    // Lone continuation byte: invalid UTF-8, which the fatal decoder rejects with a TypeError.
    throwsCleanly("invalid utf-8", () => parseManifest(Uint8Array.from([0x80, 0x81, 0x82])));
  });

  it("rejects random bytes", () => {
    const random = prng(0xbadbeef);
    for (let i = 0; i < 300; i++) {
      throwsCleanly(`random manifest #${i}`, () =>
        parseManifest(randomBytesFrom(random, Math.floor(random() * 200))),
      );
    }
  });

  it("surfaces as a clean failure through the unlock path", async () => {
    const backend = new MemoryBackend();
    await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
    backend.objects.set("vault.obscura.json", utf8('{"format":"OBSCURA-1","version":1}'));

    await assert.rejects(
      () => Vault.unlockWithPassword(backend, "pw"),
      (error: Error) => {
        assert.ok(error instanceof ObscuraError, `got ${error.name}`);
        return true;
      },
    );
  });
});

describe("fuzz: zip reader", () => {
  it("rejects random bytes", async () => {
    const random = prng(0x21b);
    for (let i = 0; i < 200; i++) {
      const bytes = randomBytesFrom(random, Math.floor(random() * 500));
      await assert.rejects(
        () => ZipReader.open(bytesSource(bytes)),
        (error: Error) => {
          assert.ok(error instanceof ObscuraError, `random zip #${i} threw ${error.name}: ${error.message}`);
          return true;
        },
      );
    }
  });

  it("rejects a real archive corrupted at any offset in its trailer", async () => {
    const zip = await buildZip([{ name: "a.jpg", data: utf8("photo") }]);
    const random = prng(0x9e3);

    for (let i = 0; i < 200; i++) {
      const corrupted = zip.slice();
      const position = Math.floor(random() * corrupted.length);
      corrupted[position] = Math.floor(random() * 256);

      try {
        const reader = await ZipReader.open(bytesSource(corrupted));
        for (const entry of reader.entries) {
          try {
            // Reading may succeed if the flipped byte landed somewhere inert, but it must never
            // return bytes that differ from what was written.
            const data = await reader.readEntry(entry, { maxBytes: 1 << 20 });
            if (entry.name === "a.jpg") assert.deepEqual(data, utf8("photo"));
          } catch (error) {
            assert.ok(error instanceof ObscuraError, `read threw ${String(error)}`);
          }
        }
      } catch (error) {
        assert.ok(error instanceof ObscuraError, `open threw ${String(error)}`);
      }
    }
  });
});

describe("fuzz: takeout sidecar", () => {
  it("never throws, whatever it is handed", () => {
    const random = prng(0x7a1);
    const inputs = [
      "",
      "null",
      "[]",
      '{"title":null}',
      '{"geoData":{"latitude":"NaN","longitude":{}}}',
      '{"people":[{"name":42},null,"sam"]}',
      '{"photoTakenTime":{"timestamp":"not-a-number"}}',
      '{"photoTakenTime":{"timestamp":"99999999999999999999"}}',
      "{".repeat(200),
    ];
    for (const input of inputs) assert.doesNotThrow(() => parseSidecar(input));
    for (let i = 0; i < 200; i++) {
      const noise = String.fromCharCode(...randomBytesFrom(random, 40).map((b) => 32 + (b % 95)));
      assert.doesNotThrow(() => parseSidecar(noise));
    }
  });
});
