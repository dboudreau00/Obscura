import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  BucketRegistry,
  ObscuraError,
  createBucket,
  defaultPolicy,
} from "../src/index.ts";

function drive(folder: string) {
  return { kind: "drive" as const, rootFolderName: folder };
}

describe("createBucket", () => {
  it("gives a photos bucket the camera roll by default and nothing else", () => {
    assert.equal(createBucket("Camera", "photos", drive("Obscura Photos")).policy.cameraRoll, true);
    assert.equal(createBucket("Docs", "drive", drive("Obscura Drive")).policy.cameraRoll, false);
    assert.equal(createBucket("Misc", "files", drive("Obscura Files")).policy.cameraRoll, false);
  });

  it("defaults to wifi-only uploads", () => {
    // Silently uploading a holiday of 4K video over cellular is a real harm, not an inconvenience.
    assert.equal(defaultPolicy("photos").wifiOnly, true);
  });

  it("starts with no vault until one is created", () => {
    assert.equal(createBucket("Camera", "photos", drive("A")).vaultId, null);
  });
});

describe("BucketRegistry", () => {
  it("rejects two buckets pointed at the same storage location", () => {
    const registry = new BucketRegistry([createBucket("Photos", "photos", drive("Obscura"))]);
    assert.throws(
      () => registry.add(createBucket("Documents", "drive", drive("obscura"))),
      (error: Error) => {
        assert.ok(error instanceof ObscuraError);
        // Two vaults interleaving objects in one folder is corruption that surfaces months later.
        assert.match(error.message, /Separate buckets need separate locations/);
        return true;
      },
    );
  });

  it("rejects duplicate names case-insensitively", () => {
    const registry = new BucketRegistry([createBucket("Photos", "photos", drive("A"))]);
    assert.throws(() => registry.add(createBucket("photos", "files", drive("B"))), /both named/);
  });

  it("allows two memory buckets, which have no shared location", () => {
    const registry = new BucketRegistry();
    registry.add(createBucket("One", "files", { kind: "memory" }));
    registry.add(createBucket("Two", "files", { kind: "memory" }));
    assert.equal(registry.list().length, 2);
  });

  it("allows only one camera-roll bucket", () => {
    const registry = new BucketRegistry([createBucket("Photos", "photos", drive("A"))]);
    assert.throws(() => registry.add(createBucket("Phone", "photos", drive("B"))), /only one bucket/);
  });

  it("moves the camera-roll claim rather than duplicating it", () => {
    const photos = createBucket("Photos", "photos", drive("A"));
    const phone = createBucket("Phone", "files", drive("B"));
    const registry = new BucketRegistry([photos, phone]);

    registry.setCameraRollBucket(phone.id);
    assert.equal(registry.cameraRollBucket()?.id, phone.id);
    assert.equal(registry.get(photos.id).policy.cameraRoll, false);

    registry.setCameraRollBucket(null);
    assert.equal(registry.cameraRollBucket(), null);
  });

  it("removes a bucket without touching its stored data", () => {
    const bucket = createBucket("Photos", "photos", drive("A"));
    const registry = new BucketRegistry([bucket]);
    registry.remove(bucket.id);
    assert.equal(registry.list().length, 0);

    // The registry never holds a backend at all, so "forget this bucket" cannot become "delete a
    // year of photos" — re-adding it with the same folder brings the vault back untouched.
    registry.add(createBucket("Photos", "photos", drive("A")));
    assert.deepEqual(registry.list()[0]!.backend, { kind: "drive", rootFolderName: "A" });
  });

  it("round-trips through serialisation", () => {
    const registry = new BucketRegistry([
      createBucket("Photos", "photos", drive("Obscura Photos")),
      createBucket("Documents", "drive", drive("Obscura Drive"), { autoLockMinutes: 1 }),
    ]);
    const restored = BucketRegistry.parse(registry.serialize());
    assert.equal(restored.list().length, 2);
    assert.equal(restored.cameraRollBucket()?.name, "Photos");
    assert.equal(restored.list()[1]!.policy.autoLockMinutes, 1);
  });

  it("fills in policy fields added after the registry was written", () => {
    // An older app version wrote a bucket with no autoLockMinutes. It must come back with the
    // default rather than with `undefined`, which would disable auto-lock silently.
    const legacy = JSON.stringify({
      version: 1,
      buckets: [
        {
          id: "bkt_old",
          name: "Legacy",
          purpose: "files",
          backend: { kind: "drive", rootFolderName: "Old" },
          vaultId: "vlt_old",
          createdAt: "2025-01-01T00:00:00.000Z",
          policy: { cameraRoll: false, wifiOnly: true },
        },
      ],
    });
    const restored = BucketRegistry.parse(legacy);
    assert.equal(restored.list()[0]!.policy.autoLockMinutes, 5);
    assert.equal(restored.list()[0]!.policy.chunkSize, 262144);
  });

  it("rejects a registry from an unknown version rather than guessing", () => {
    assert.throws(() => BucketRegistry.parse('{"version":99,"buckets":[]}'), /unsupported/);
    assert.throws(() => BucketRegistry.parse("not json"), /not valid JSON/);
    assert.throws(() => BucketRegistry.parse('{"version":1}'), /no bucket list/);
  });

  it("reports a missing bucket by id", () => {
    assert.throws(() => new BucketRegistry().get("bkt_nope"), /no such bucket/);
  });
});
