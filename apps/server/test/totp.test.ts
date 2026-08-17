import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { fromBase32, hotp, toBase32, totp, verifyTotp } from "../src/totp.ts";

/** RFC 6238 Appendix B uses the ASCII seed "12345678901234567890". */
const RFC_SECRET = Buffer.from("12345678901234567890", "ascii");

describe("HOTP (RFC 4226 Appendix D)", () => {
  const expected = [
    "755224", "287082", "359152", "969429", "338314",
    "254676", "287922", "162583", "399871", "520489",
  ];
  it("matches the published counter vectors", () => {
    expected.forEach((code, counter) => {
      assert.equal(hotp(RFC_SECRET, counter), code, `counter ${counter}`);
    });
  });
});

describe("TOTP (RFC 6238 Appendix B)", () => {
  // The RFC's SHA-1 rows, using 8 digits as the test table specifies.
  const cases: Array<[number, string]> = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];

  for (const [seconds, code] of cases) {
    it(`matches the published vector at T=${seconds}`, () => {
      assert.equal(totp(RFC_SECRET, seconds * 1000, { digits: 8 }), code);
    });
  }
});

describe("base32", () => {
  it("round-trips", () => {
    assert.deepEqual(fromBase32(toBase32(RFC_SECRET)), RFC_SECRET);
  });

  it("produces the conventional encoding of the RFC seed", () => {
    assert.equal(toBase32(RFC_SECRET), "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
  });
});

describe("verification", () => {
  const now = 1_700_000_000_000;

  it("accepts the current code", () => {
    const result = verifyTotp(RFC_SECRET, totp(RFC_SECRET, now), { atMs: now });
    assert.equal(result.valid, true);
  });

  it("tolerates one step of clock drift in each direction", () => {
    for (const skew of [-30_000, 30_000]) {
      const code = totp(RFC_SECRET, now + skew);
      assert.equal(verifyTotp(RFC_SECRET, code, { atMs: now }).valid, true, `skew ${skew}`);
    }
  });

  it("rejects a code two steps away", () => {
    const code = totp(RFC_SECRET, now + 90_000);
    assert.equal(verifyTotp(RFC_SECRET, code, { atMs: now }).valid, false);
  });

  it("rejects a wrong code", () => {
    assert.equal(verifyTotp(RFC_SECRET, "000000", { atMs: now }).valid, false);
  });

  it("rejects replay of an already-used counter", () => {
    const code = totp(RFC_SECRET, now);
    const first = verifyTotp(RFC_SECRET, code, { atMs: now });
    assert.equal(first.valid, true);
    // Same code, same window, but the server has recorded that counter — must not pass twice.
    const replay = verifyTotp(RFC_SECRET, code, { atMs: now, lastUsedCounter: first.counter });
    assert.equal(replay.valid, false);
  });
});
