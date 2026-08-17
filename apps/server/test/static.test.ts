import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";

process.env.OBSCURA_NO_LISTEN = "1";
process.env.OBSCURA_DB = ":memory:";
process.env.OBSCURA_LOG_SILENT = "1";
process.env.OBSCURA_STATIC_DIR = resolve(import.meta.dirname, "../../web/dist");

const { server } = await import("../src/index.ts");
let base = "";
before(async () => {
  await new Promise<void>((r) => server.listen(0, r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(async () => { await new Promise<void>((r) => server.close(() => r())); });

describe("static console hosting", () => {
  it("serves the SPA shell at the root", async () => {
    const response = await fetch(`${base}/`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await response.text(), /<div id="root">|<script/);
  });

  it("sends a console CSP that forbids inline script and framing", async () => {
    const csp = (await fetch(`${base}/`)).headers.get("content-security-policy") ?? "";
    assert.match(csp, /script-src 'self'/);
    assert.equal(csp.includes("unsafe-eval"), false);
    assert.match(csp, /frame-ancestors 'none'/);
    // The console must only be able to reach its own origin and Google's APIs; without this an
    // injected script could post a decrypted file anywhere.
    assert.match(csp, /connect-src 'self' https:\/\/www\.googleapis\.com/);
  });

  it("never caches the shell but caches fingerprinted assets forever", async () => {
    assert.equal((await fetch(`${base}/`)).headers.get("cache-control"), "no-store");
    const listing = await (await fetch(`${base}/`)).text();
    const asset = /\/assets\/[A-Za-z0-9._-]+\.js/.exec(listing)?.[0];
    assert.ok(asset, "expected a fingerprinted asset in the shell");
    const assetResponse = await fetch(`${base}${asset}`);
    assert.equal(assetResponse.status, 200);
    assert.match(assetResponse.headers.get("cache-control") ?? "", /immutable/);
  });

  it("refuses path traversal", async () => {
    for (const attempt of [
      "/../../package.json",
      "/../../../etc/passwd",
      "/assets/../../package.json",
      "/%2e%2e%2f%2e%2e%2fpackage.json",
    ]) {
      const response = await fetch(`${base}${attempt}`);
      const body = await response.text();
      assert.equal(body.includes('"@obscura/root"'), false, `${attempt} leaked package.json`);
      assert.equal(body.includes("root:x:"), false, `${attempt} leaked /etc/passwd`);
    }
  });

  it("404s a missing asset rather than returning the shell", async () => {
    // Returning HTML for a missing .js is how "unexpected token <" bugs happen.
    const response = await fetch(`${base}/assets/does-not-exist.js`);
    assert.equal(response.status, 404);
  });

  it("serves the shell for a client-side route", async () => {
    const response = await fetch(`${base}/some/deep/link`);
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/html/);
  });

  it("still routes the API ahead of static files", async () => {
    const response = await fetch(`${base}/v1/health`);
    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { ok: boolean }).ok, true);
  });
});
