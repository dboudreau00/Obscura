import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { freeName, maxNameBytes, utf8 } from "../src/index.ts";

const vectors = JSON.parse(readFileSync(new URL("../vectors/freename.json", import.meta.url), "utf8")) as {
  cases: Array<{ wanted: string; taken: string[]; free: string }>;
};

test("freeName matches the shared vectors", () => {
  for (const { wanted, taken, free } of vectors.cases) {
    assert.equal(freeName(wanted, (name) => taken.includes(name)), free);
  }
});

test("freeName keeps the extension and counts up", () => {
  const taken = new Set(["photo.jpg", "photo (2).jpg"]);
  assert.equal(freeName("photo.jpg", (name) => taken.has(name)), "photo (3).jpg");
  assert.equal(freeName("other.jpg", (name) => taken.has(name)), "other.jpg");
  assert.equal(freeName(".bashrc", (name) => name === ".bashrc"), ".bashrc (2)");
});

test("freeName never returns a taken name or one the vault would refuse", () => {
  for (const wanted of vectors.cases.map((entry) => entry.wanted)) {
    const taken = new Set([wanted]);
    for (let i = 0; i < 12; i++) {
      const name = freeName(wanted, (candidate) => taken.has(candidate));
      assert.ok(!taken.has(name));
      assert.ok(utf8(name).length <= maxNameBytes("file"));
      assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(name), "no half of a surrogate pair");
      taken.add(name);
    }
  }
});
