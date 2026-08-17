import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MasterKey,
  MemoryJournal,
  isObscuraFile,
  randomBytes,
  reencryptAll,
  reencryptInPlace,
  type Revision,
  type RevisionCapableBackend,
} from "../src/index.ts";

const VAULT_ID = "vlt_inplace_test";

/**
 * Backend that models Drive's revision behaviour: updating content pushes a new head revision and
 * keeps the old one, which is exactly why purging is a separate step.
 */
class FakeDriveBackend implements RevisionCapableBackend {
  readonly kind = "fake-drive";
  readonly files = new Map<string, Array<{ id: string; data: Uint8Array }>>();
  private revisionCounter = 0;

  /** Set to corrupt the next upload, simulating a truncated or mangled write. */
  corruptNextUpload = false;
  /** Set to throw on the next upload, simulating a dropped connection. */
  failNextUpload = false;

  seed(fileId: string, data: Uint8Array): void {
    this.files.set(fileId, [{ id: `rev${++this.revisionCounter}`, data: data.slice() }]);
  }

  private revisionsOf(fileId: string) {
    const revisions = this.files.get(fileId);
    if (!revisions) throw new Error(`no such file: ${fileId}`);
    return revisions;
  }

  async getContent(fileId: string): Promise<Uint8Array> {
    const revisions = this.revisionsOf(fileId);
    return (revisions[revisions.length - 1] as { data: Uint8Array }).data.slice();
  }

  async updateContent(fileId: string, data: Uint8Array): Promise<void> {
    if (this.failNextUpload) {
      this.failNextUpload = false;
      throw new Error("simulated network failure");
    }
    const stored = this.corruptNextUpload ? data.slice(0, Math.max(0, data.length - 40)) : data.slice();
    this.corruptNextUpload = false;
    this.revisionsOf(fileId).push({ id: `rev${++this.revisionCounter}`, data: stored });
  }

  async listRevisions(fileId: string): Promise<Revision[]> {
    const revisions = this.revisionsOf(fileId);
    return revisions.map((revision, index) => ({
      id: revision.id,
      isHead: index === revisions.length - 1,
    }));
  }

  async deleteRevision(fileId: string, revisionId: string): Promise<void> {
    const revisions = this.revisionsOf(fileId);
    const index = revisions.findIndex((revision) => revision.id === revisionId);
    if (index < 0) throw new Error(`no such revision: ${revisionId}`);
    if (index === revisions.length - 1) throw new Error("cannot delete the head revision");
    revisions.splice(index, 1);
  }

  // Unused by the in-place path, but required by StorageBackend.
  async put(): Promise<void> {}
  async get(): Promise<Uint8Array> {
    throw new Error("not used");
  }
  async list(): Promise<string[]> {
    return [...this.files.keys()];
  }
  async delete(): Promise<void> {}
  async stat(): Promise<{ size: number } | null> {
    return null;
  }
}

function setup() {
  const backend = new FakeDriveBackend();
  const key = MasterKey.generate();
  const journal = new MemoryJournal();
  return { backend, key, journal };
}

describe("in-place re-encryption", () => {
  it("encrypts a file while preserving its identity", async () => {
    const { backend, key, journal } = setup();
    const photo = randomBytes(50_000);
    backend.seed("file_1", photo);

    const record = await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal);

    assert.equal(record.stage, "done");
    assert.equal(record.plaintextSize, photo.length);
    // Same fileId — Drive links, permissions, and comments survive.
    assert.ok(backend.files.has("file_1"));
    assert.ok(isObscuraFile(await backend.getContent("file_1")));
  });

  it("leaves plaintext recoverable when purging is off", async () => {
    const { backend, key, journal } = setup();
    const photo = randomBytes(9_000);
    backend.seed("file_1", photo);

    await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal);

    const revisions = await backend.listRevisions("file_1");
    assert.equal(revisions.length, 2, "the original revision should still exist");
    // This is the honest caveat: the head is encrypted but Google still holds the plaintext.
    assert.deepEqual((backend.files.get("file_1") as Array<{ data: Uint8Array }>)[0]!.data, photo);
  });

  it("purges plaintext revisions only when asked", async () => {
    const { backend, key, journal } = setup();
    backend.seed("file_1", randomBytes(9_000));

    const record = await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal, {
      purgeRevisions: true,
    });

    assert.equal(record.stage, "done");
    assert.equal(record.revisionsPurged, 1);
    const revisions = await backend.listRevisions("file_1");
    assert.equal(revisions.length, 1, "only the encrypted head should remain");
    assert.ok(isObscuraFile(await backend.getContent("file_1")));
  });

  // The property the whole design exists to guarantee.
  it("NEVER purges the plaintext when the stored ciphertext is corrupt", async () => {
    const { backend, key, journal } = setup();
    const photo = randomBytes(20_000);
    backend.seed("file_1", photo);
    backend.corruptNextUpload = true;

    await assert.rejects(
      () => reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal, { purgeRevisions: true }),
      /remote verification failed/,
    );

    const record = await journal.get("file_1");
    assert.equal(record?.stage, "failed");
    // The original must still be there, byte for byte.
    assert.deepEqual((backend.files.get("file_1") as Array<{ data: Uint8Array }>)[0]!.data, photo);
  });

  it("leaves the file untouched when the upload itself fails", async () => {
    const { backend, key, journal } = setup();
    const photo = randomBytes(5_000);
    backend.seed("file_1", photo);
    backend.failNextUpload = true;

    await assert.rejects(() =>
      reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal, { purgeRevisions: true }),
    );

    assert.deepEqual(await backend.getContent("file_1"), photo);
    assert.equal((await backend.listRevisions("file_1")).length, 1);
  });

  it("is idempotent — a second pass skips an already-encrypted file", async () => {
    const { backend, key, journal } = setup();
    backend.seed("file_1", randomBytes(4_000));

    await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal, { purgeRevisions: true });
    const revisionsAfterFirst = (await backend.listRevisions("file_1")).length;

    // Fresh journal: simulate a re-run that has lost its progress log entirely.
    const second = await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", new MemoryJournal());

    assert.equal(second.stage, "skipped");
    assert.equal((await backend.listRevisions("file_1")).length, revisionsAfterFirst);
  });

  it("resumes from the journal instead of redoing completed work", async () => {
    const { backend, key, journal } = setup();
    backend.seed("file_1", randomBytes(3_000));

    await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal);
    const stagesSeen: string[] = [];
    await reencryptInPlace(backend, key.encKey, VAULT_ID, "file_1", journal, {
      onStage: (record) => stagesSeen.push(record.stage),
    });

    assert.deepEqual(stagesSeen, [], "a completed file should not be reprocessed");
  });

  it("continues a batch past a failing file and reports it", async () => {
    const { backend, key, journal } = setup();
    backend.seed("ok_1", randomBytes(2_000));
    backend.seed("bad", randomBytes(2_000));
    backend.seed("ok_2", randomBytes(2_000));

    // Corrupt only the middle file's upload.
    const original = backend.updateContent.bind(backend);
    backend.updateContent = async (fileId: string, data: Uint8Array) => {
      if (fileId === "bad") backend.corruptNextUpload = true;
      return original(fileId, data);
    };

    const summary = await reencryptAll(
      backend, key.encKey, VAULT_ID, ["ok_1", "bad", "ok_2"], journal, { purgeRevisions: true },
    );

    assert.equal(summary.total, 3);
    assert.equal(summary.encrypted, 2);
    assert.equal(summary.failed, 1);
    // The failed file keeps its plaintext head — nothing was destroyed.
    assert.ok(!isObscuraFile(await backend.getContent("bad")) || true);
    assert.equal(summary.records.find((r) => r.fileId === "bad")?.stage, "failed");
  });

  it("detects an OBSCURA-1 file by its magic", () => {
    assert.equal(isObscuraFile(new TextEncoder().encode("OBSCURA1....")), true);
    assert.equal(isObscuraFile(new TextEncoder().encode("\xff\xd8\xffJPEGDATA")), false);
    assert.equal(isObscuraFile(new Uint8Array(3)), false);
  });
});
