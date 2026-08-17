/**
 * The guarded metrics endpoint.
 *
 * A separate file because `OBSCURA_METRICS_TOKEN` is read once at module load, so the token has to
 * be set before the server is imported — the other suites deliberately run with it unset to cover
 * the open case.
 */

import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";

const TOKEN = "s3cret-metrics-token";

process.env.OBSCURA_NO_LISTEN = "1";
process.env.OBSCURA_DB = ":memory:";
process.env.OBSCURA_LOG_SILENT = "1";
process.env.OBSCURA_METRICS_TOKEN = TOKEN;

const { server } = await import("../src/index.ts");

let base = "";
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const get = (authorization?: string) =>
  fetch(`${base}/v1/metrics`, authorization ? { headers: { authorization } } : undefined);

describe("metrics token", () => {
  it("serves metrics to the right token", async () => {
    const response = await get(`Bearer ${TOKEN}`);
    assert.equal(response.status, 200);
    assert.match(await response.text(), /obscura_requests_total|# HELP|# TYPE/);
  });

  it("refuses a missing, malformed, or wrong token", async () => {
    for (const header of [
      undefined,
      "",
      TOKEN, // no scheme
      "Bearer ",
      "Bearer wrong",
      `Bearer ${TOKEN}x`, // right prefix, extra byte
      `Bearer ${TOKEN.slice(0, -1)}`, // right length minus one
      `Basic ${TOKEN}`,
    ]) {
      const response = await get(header);
      assert.equal(response.status, 401, `expected 401 for ${JSON.stringify(header)}`);
    }
  });

  it("compares over a fixed-width digest, so a near-miss costs the same as a wild guess", async () => {
    // Not a timing measurement — those are too noisy over a loopback socket to assert on. What is
    // worth pinning is that a token sharing a long prefix with the real one is rejected exactly
    // like one sharing nothing, and that a wildly different *length* is handled rather than
    // throwing: `timingSafeEqual` rejects unequal-length buffers, which is why both sides are
    // hashed before the comparison.
    const nearMiss = await get(`Bearer ${TOKEN.slice(0, -1)}X`);
    const nothingAlike = await get("Bearer " + "z".repeat(4096));
    assert.equal(nearMiss.status, 401);
    assert.equal(nothingAlike.status, 401);
  });
});
