/**
 * The Drive backend against a fake that behaves the way Google's documentation allows it to: failing in
 * passing, listing in pages and in no useful order, and holding two things of one name.
 *
 * None of this has talked to real Google.
 */

import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  GoogleDriveBackend,
  LockedError,
  NameTakenError,
  NotFoundError,
  ObscuraError,
  SignInRequiredError,
  StorageFullError,
  StorageUnavailableError,
  UnlockError,
  Vault,
  addPasskeyWrap,
  exportVault,
  fsck,
  listTrash,
  moveToTrash,
  parseManifest,
  randomBytes,
  restoreFromTrash,
  unlockWithPassword,
  type GoogleDriveBackendOptions,
} from "../src/index.ts";
import { FakeDrive, googleError, type Fault } from "./fake-drive.ts";
import { FAST_ARGON2, read, text } from "./helpers.ts";

const MB = 1024 * 1024;
const FOLDER = "application/vnd.google-apps.folder";

function device(drive: FakeDrive, options: Partial<GoogleDriveBackendOptions> = {}) {
  const waits: number[] = [];
  const backend = new GoogleDriveBackend({
    getAccessToken: async () => "token",
    fetchImpl: async (url, init) => {
      await new Promise((resolve) => setImmediate(resolve)); // long enough for another device to get in between
      return drive.fetch(url, init);
    },
    sleep: async (ms) => void waits.push(ms),
    ...options,
  });
  return { backend, waits };
}

const createVault = async (backend: GoogleDriveBackend, password = "pw") =>
  (await Vault.create(backend, password, { argon2: FAST_ARGON2 })).vault;

/** Fail the nth request that matches, and only that one. */
function failNth(n: number, failure: () => Response | "drop", matches: (r: Parameters<Fault>[0]) => boolean = () => true): Fault {
  let seen = 0;
  return (request) => (matches(request) && ++seen === n ? failure() : null);
}

const names = async (vault: Vault, path = "") => (await vault.list(path)).map((entry) => entry.name);
const blobs = (drive: FakeDrive) => [...drive.files.values()].filter((file) => file.mimeType !== FOLDER);

describe("a request that fails in passing", () => {
  const passing: Array<[string, () => Response | "drop"]> = [
    ["429", () => googleError(429, "rateLimitExceeded")],
    ["403 rateLimitExceeded", () => googleError(403, "rateLimitExceeded")],
    ["403 userRateLimitExceeded", () => googleError(403, "userRateLimitExceeded")],
    ["500", () => googleError(500, "backendError")],
    ["502 without a body", () => new Response(null, { status: 502 })],
    ["503", () => googleError(503, "backendError")],
    ["a dropped connection", () => "drop"],
  ];

  for (const [label, failure] of passing) {
    it(`${label}: is tried again, whichever request it hits`, async () => {
      for (let n = 1; ; n++) {
        const drive = new FakeDrive();
        const { backend, waits } = device(drive);
        const vault = await createVault(backend);
        const before = drive.requestCount;
        drive.fault = failNth(n, failure);
        await vault.writeFile("Trip/a.jpg", text("a"));
        const requests = drive.requestCount - before;
        drive.fault = null;
        if (waits.length === 0) break; // there was no nth request: every one has had its turn
        assert.equal(waits.length, 1);
        assert.ok(waits[0]! >= 1000 && waits[0]! <= 2000, `waited ${waits[0]}`);
        assert.ok(requests < 30);
        assert.equal(read(await vault.readFile("Trip/a.jpg")), "a");
        assert.equal((await fsck(vault)).healthy, true, `request ${n}`);
      }
    });
  }

  it("does not store anything twice when only the answer got lost", async () => {
    for (let n = 1; ; n++) {
      const drive = new FakeDrive();
      const { backend, waits } = device(drive);
      const vault = await createVault(backend);
      await vault.writeFile("old.txt", text("old"));
      let seen = 0;
      drive.loseAnswer = () => ++seen === n;
      await vault.writeFile("Trip/a.jpg", text("a"));
      await vault.moveFile("old.txt", "Trip/new.txt");
      await vault.deleteFile("Trip/new.txt", { permanent: true });
      drive.loseAnswer = null;
      if (waits.length === 0) break;
      assert.deepEqual(await names(vault, "Trip"), ["a.jpg"], `answer ${n}`);
      // The vault file, two markers, one pointer and one photo. Nothing doubled, nothing left over.
      assert.equal(blobs(drive).length, 5, `answer ${n}: ${blobs(drive).map((f) => f.name)}`);
    }
  });

  it("waits as long as Google asks for, and says so when that is too long", async () => {
    const drive = new FakeDrive();
    const { backend, waits } = device(drive);
    const vault = await createVault(backend);
    drive.fault = failNth(1, () => googleError(429, "rateLimitExceeded", { "retry-after": "17" }));
    await vault.list("");
    assert.deepEqual(waits, [17_000]);

    waits.length = 0;
    const date = new Date(Date.now() + 40_000).toUTCString();
    drive.fault = failNth(1, () => googleError(503, "backendError", { "retry-after": date }));
    await vault.list("");
    assert.ok(waits[0]! > 35_000 && waits[0]! <= 41_000, String(waits));

    drive.fault = () => googleError(429, "rateLimitExceeded", { "retry-after": "3600" });
    await assert.rejects(() => vault.list(""), StorageUnavailableError);
    assert.equal(waits.length, 1);
  });

  it("gives up after a while with an error that ends a batch", async () => {
    for (const failure of [() => googleError(503, "backendError"), () => "drop" as const]) {
      const drive = new FakeDrive();
      const { backend, waits } = device(drive);
      const vault = await createVault(backend);
      drive.fault = failure;
      const before = drive.requestCount;
      await assert.rejects(() => vault.writeFile("a.txt", text("a")), StorageUnavailableError);
      assert.equal(drive.requestCount - before, 6);
      assert.equal(waits.length, 5);
      for (const [i, wait] of waits.entries()) assert.ok(wait >= 2 ** i * 1000 && wait <= 2 ** i * 1000 + 1000, String(waits));
    }
  });

  it("repeats a download that breaks off in the middle", async () => {
    const drive = new FakeDrive();
    let broken = 0;
    const { backend } = device(drive, {
      fetchImpl: async (url, init) => {
        const response = await drive.fetch(url, init);
        if (!url.includes("alt=media") || broken++ > 0) return response;
        const torn = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(10));
            controller.error(new TypeError("terminated"));
          },
        });
        return new Response(torn, { status: 200 });
      },
    });
    await backend.put("x.obs", randomBytes(1000));
    assert.equal((await backend.get("x.obs")).length, 1000);
    assert.equal(broken, 2);
  });
});

describe("a refusal", () => {
  for (const [reason, type, words] of [
    ["storageQuotaExceeded", StorageFullError, /full/],
    ["dailyLimitExceeded", StorageUnavailableError, /tomorrow/],
    ["domainPolicy", StorageUnavailableError, /administrator/],
    ["insufficientFilePermissions", ObscuraError, /did not allow this/],
    ["somethingNew", ObscuraError, /somethingNew/],
  ] as const) {
    it(`${reason} is not repeated and says what it is about`, async () => {
      const drive = new FakeDrive();
      const { backend, waits } = device(drive);
      const vault = await createVault(backend);
      drive.fault = () => googleError(403, reason);
      const before = drive.requestCount;
      await assert.rejects(
        () => vault.writeFile("a.txt", text("a")),
        (error: unknown) => error instanceof type && words.test(error.message),
      );
      assert.equal(drive.requestCount - before, 1);
      assert.deepEqual(waits, []);
    });
  }
});

describe("an expired sign-in", () => {
  it("asks for a new token once and carries on, in the middle of a large upload too", async () => {
    const drive = new FakeDrive();
    drive.tokens = new Set(["one"]);
    let token = "one";
    const refused: string[] = [];
    const { backend } = device(drive, {
      getAccessToken: async (rejected) => {
        if (rejected) {
          refused.push(rejected);
          token = "two";
          drive.tokens = new Set(["two"]);
        }
        return token;
      },
    });
    const vault = await createVault(backend);
    const video = randomBytes(20 * MB);
    const source = async function* () {
      for (let at = 0; at < video.length; at += MB) {
        if (at === 10 * MB) drive.tokens = new Set(); // the hour is over
        yield video.subarray(at, at + MB);
      }
    };
    await vault.writeStream("video.mp4", video.length, source());
    assert.deepEqual(await vault.readFile("video.mp4"), video);
    assert.deepEqual(refused, ["one"]);
  });

  it("is an error of its own when there is no new token, or that one is refused as well", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    const vault = await createVault(backend);
    drive.tokens = new Set(["another"]);
    await assert.rejects(() => vault.list(""), SignInRequiredError);

    let asked = 0;
    const other = device(drive, { getAccessToken: async () => `guess ${asked++}` }).backend;
    await assert.rejects(() => other.list(""), SignInRequiredError);
    assert.equal(asked, 2);

    const cancelled = device(drive, {
      getAccessToken: async (rejected) => {
        if (rejected) throw new SignInRequiredError("cancelled");
        return "old";
      },
    }).backend;
    await assert.rejects(() => cancelled.list(""), /cancelled/);
  });
});

describe("a large upload", () => {
  const video = randomBytes(20 * MB + 5);
  const pieces = function* () {
    for (let at = 0; at < video.length; at += 3 * MB) yield video.subarray(at, at + 3 * MB);
  };
  const toSession = ({ url }: { url: URL }) => url.pathname.startsWith("/upload/session/");

  async function uploaded(prepare: (drive: FakeDrive) => void, viaStream = true) {
    const drive = new FakeDrive();
    const { backend, waits } = device(drive);
    await backend.put("first.obs", randomBytes(1)); // folders and ids are in place, only the upload is counted
    prepare(drive);
    if (viaStream) await backend.putStream("video.obs", video.length, pieces());
    else await backend.put("video.obs", video);
    drive.fault = null;
    drive.loseAnswer = null;
    assert.equal(drive.named("video.obs").length, 1);
    assert.deepEqual(drive.head(drive.named("video.obs")[0]!), video);
    return { drive, waits };
  }

  it("goes in parts of 256 KiB multiples, as a stream or in one piece", async () => {
    for (const viaStream of [true, false]) {
      const sizes: number[] = [];
      await uploaded((drive) => {
        drive.fault = (request) => {
          if (toSession(request)) {
            const [, start, end] = /bytes (\d+)-(\d+)/.exec(request.headers.get("content-range") ?? "") ?? [];
            sizes.push(Number(end) - Number(start) + 1);
          }
          return null;
        };
      }, viaStream);
      assert.deepEqual(sizes, [8 * MB, 8 * MB, 4 * MB + 5]);
    }
  });

  it("continues from where Google says it got to", async () => {
    await uploaded((drive) => void (drive.keepOfPart = 768 * 1024));
  });

  it("survives a failure of any request on the way", async () => {
    for (const failure of [() => "drop" as const, () => googleError(503, "backendError"), () => googleError(403, "rateLimitExceeded")]) {
      for (let n = 1; n <= 3; n++) await uploaded((drive) => void (drive.fault = failNth(n, failure, toSession)));
    }
  });

  it("asks how far it got when an answer is lost, the last one included", async () => {
    for (let n = 1; n <= 3; n++) {
      const { drive } = await uploaded((drive) => {
        let seen = 0;
        drive.loseAnswer = (request) => toSession(request) && ++seen === n;
      });
      assert.equal(drive.sessions.size, 1);
    }
  });

  it("works where the browser does not get to see how much arrived", async () => {
    const drive = new FakeDrive();
    const backend = new GoogleDriveBackend({
      getAccessToken: async () => "t",
      sleep: async () => {},
      fetchImpl: async (url, init) => {
        const response = await drive.fetch(url, init);
        return response.status === 308 ? new Response(null, { status: 308 }) : response;
      },
    });
    await backend.putStream("video.obs", video.length, pieces());
    assert.deepEqual(drive.head(drive.named("video.obs")[0]!), video);
  });

  it("starts over when the session is lost and everything is still at hand, and otherwise says so", async () => {
    const lose = (drive: FakeDrive) => {
      drive.fault = failNth(2, () => googleError(404, "notFound"), toSession);
    };
    const { drive } = await uploaded(lose, false);
    assert.equal(drive.sessions.size, 2);

    const other = new FakeDrive();
    lose(other);
    const { backend } = device(other);
    await assert.rejects(() => backend.putStream("video.obs", video.length, pieces()), /before it was complete/);
    assert.equal(other.named("video.obs").length, 0);
  });

  it("does not make the file appear before the source has finished", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    const vault = await createVault(backend);
    const before = blobs(drive).length;
    const source = async function* () {
      yield* pieces();
      vault.lock();
    };
    await assert.rejects(() => vault.writeStream("video.mp4", video.length, source()), LockedError);
    const complete = async function* () {
      yield* pieces();
      throw new Error("never mind");
    };
    await assert.rejects(() => backend.putStream("video.obs", video.length, complete()), /never mind/);
    await assert.rejects(() => backend.create("video.obs", video.length, complete()), /never mind/);
    assert.equal(blobs(drive).length, before);
  });

  it("replaces an existing file in place", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    await backend.put("video.obs", video);
    const [file] = drive.named("video.obs");
    await backend.putStream("video.obs", 6 * MB, [new Uint8Array(6 * MB)]);
    await backend.put("video.obs", video);
    assert.deepEqual(drive.named("video.obs").map((f) => f.id), [file!.id]);
    assert.equal(file!.revisions.length, 3);
  });
});

describe("lists that come in pages", () => {
  it("are read to the end, whatever they are lists of", async () => {
    const drive = new FakeDrive();
    drive.pageSize = 2;
    const { backend } = device(drive);
    const vault = await createVault(backend);
    const files = Array.from({ length: 7 }, (_, i) => `${i}.jpg`);
    for (const name of files) await vault.writeFile(`Trip/${name}`, text(name));
    assert.deepEqual(await names(vault, "Trip"), files);
    assert.equal((await fsck(vault)).healthy, true);
    assert.equal((await backend.list("")).length, blobs(drive).length);

    for (let i = 0; i < 6; i++) {
      await vault.updateManifest((m) => addPasskeyWrap(m, vault.masterKey, new Uint8Array(32), `cred-${i}`));
    }
    const [manifest] = drive.named("vault.obscura.json");
    assert.equal(manifest!.revisions.length, 7);
    assert.equal(await vault.changePassword("pw", "next", { params: FAST_ARGON2 }), false);
    assert.equal(manifest!.revisions.length, 1);
  });

  it("cost a page or two for a whole vault, not a request per folder", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    const vault = await createVault(backend);
    for (let i = 0; i < 15; i++) await vault.writeFile(`${i}/a.txt`, text("a"));
    const before = drive.requestCount;
    assert.equal((await backend.list("")).length, blobs(drive).length);
    assert.ok(drive.requestCount - before <= 2, `${drive.requestCount - before} requests`);
  });
});

describe("two of the same name", () => {
  const folders = (drive: FakeDrive, name: string) => drive.named(name).filter((file) => file.mimeType === FOLDER);
  const addFolder = async (drive: FakeDrive, name: string, parents: string[] = []) => {
    const response = await drive.fetch("https://www.googleapis.com/drive/v3/files", {
      method: "POST",
      body: JSON.stringify({ name, parents, mimeType: FOLDER }),
    });
    return ((await response.json()) as { id: string }).id;
  };

  it("looking into a Drive leaves nothing behind in it", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    assert.equal((await Vault.inspect(backend)).state, "empty");
    assert.deepEqual([await backend.list("d/"), await backend.stat("vault.obscura.json")], [[], null]);
    await backend.delete("d/none.obs");
    await assert.rejects(() => backend.get("vault.obscura.json"), NotFoundError);
    assert.equal(drive.files.size, 0);

    // Two writers that find nothing make one folder, not two.
    await Promise.all([backend.put("a.txt", text("a")), backend.put("b.txt", text("b"))]);
    assert.equal(drive.named("Obscura").length, 1);
  });

  it("root folders: both devices settle on one", async () => {
    const drive = new FakeDrive();
    const [a, b] = [device(drive).backend, device(drive).backend];
    const [one, two] = await Promise.all([a.ensureRoot(), b.ensureRoot()]);
    assert.equal(folders(drive, "Obscura").length, 2, "the race did not happen, so this proved nothing");
    assert.equal(one, two);
    assert.equal(await device(drive).backend.ensureRoot(), one);
  });

  it("root folders: the one with the vault counts, and two of those are for a person to sort out", async () => {
    const drive = new FakeDrive();
    const empty = await addFolder(drive, "Obscura");
    const real = await addFolder(drive, "Obscura");
    await createVault(device(drive, { rootFolderId: real }).backend);
    assert.equal(await device(drive).backend.ensureRoot(), real);

    await createVault(device(drive, { rootFolderId: empty }).backend);
    await assert.rejects(() => device(drive).backend.ensureRoot(), /more than one holds a vault/);
    // Whoever remembers which one it was is not bothered by the other.
    assert.equal(await device(drive, { rootFolderId: real }).backend.ensureRoot(), real);
  });

  it("a remembered root folder that is gone is not replaced by a new one", async () => {
    const drive = new FakeDrive();
    const root = await device(drive).backend.ensureRoot();
    drive.files.get(root)!.trashed = true;
    for (const id of [root, "from-another-account"]) {
      const { backend } = device(drive, { rootFolderId: id });
      await assert.rejects(() => Vault.inspect(backend), StorageUnavailableError);
      await assert.rejects(() => createVault(backend), StorageUnavailableError);
    }
    assert.equal(folders(drive, "Obscura").length, 1);
  });

  it("storage folders: what is in the second one is not out of sight", async () => {
    const drive = new FakeDrive();
    const vault = await createVault(device(drive).backend);
    await vault.writeFile("a.txt", text("a"));
    // The physical folder of the root directory, once more, with a file that another device put there.
    const marker = drive.named(".dir")[0]!;
    const directory = drive.files.get(marker.parents[0]!)!;
    const twin = await addFolder(drive, directory.name, directory.parents);
    await vault.writeFile("b.txt", text("b"));
    const stored = blobs(drive).at(-1)!;
    stored.parents = [twin];

    const fresh = await Vault.unlockWithPassword(device(drive).backend, "pw");
    assert.deepEqual(await names(fresh), ["a.txt", "b.txt"]);
    assert.equal(read(await fresh.readFile("b.txt")), "b");
    assert.equal((await fsck(fresh)).healthy, true);
    await fresh.moveFile("b.txt", "c.txt");
    assert.deepEqual(await names(fresh), ["a.txt", "c.txt"]);
  });

  it("new vault folders: both devices write into the same one", async () => {
    const drive = new FakeDrive();
    const phone = await createVault(device(drive).backend);
    const web = await Vault.unlockWithPassword(device(drive).backend, "pw");
    await Promise.all([phone.writeFile("Trip/phone.jpg", text("p")), web.writeFile("Trip/web.jpg", text("w"))]);
    for (const vault of [phone, web, await Vault.unlockWithPassword(device(drive).backend, "pw")]) {
      assert.deepEqual(await names(vault, "Trip"), ["phone.jpg", "web.jpg"]);
      assert.deepEqual((await vault.listDetailed("")).unreadable, []);
    }
    assert.equal((await fsck(web)).healthy, true);
  });

  it("vaults: the second device is told, and the first vault stays", async () => {
    const drive = new FakeDrive();
    const outcomes = await Promise.allSettled([createVault(device(drive).backend, "one"), createVault(device(drive).backend, "two")]);
    assert.deepEqual(outcomes.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
    const winner = outcomes[0]!.status === "fulfilled" ? "one" : "two";
    assert.equal(drive.named("vault.obscura.json").length, 1);
    await Vault.unlockWithPassword(device(drive).backend, winner);
  });

  it("files: two devices storing one name at the same moment keep both", async () => {
    // Every way the two can interleave: one of them a few requests ahead of the other.
    for (let lead = -6; lead <= 6; lead++) {
      const drive = new FakeDrive();
      const a = await createVault(device(drive).backend);
      const b = await Vault.unlockWithPassword(device(drive).backend, "pw");
      const later = async (ticks: number) => {
        for (let i = 0; i < ticks; i++) await new Promise((resolve) => setImmediate(resolve));
      };
      const write = async (vault: Vault, ticks: number, content: string) => {
        await later(ticks);
        return vault.writeFile("IMG.jpg", text(content), "rename");
      };
      await Promise.all([write(a, Math.max(0, lead), "from a"), write(b, Math.max(0, -lead), "from b")]);
      const fresh = await Vault.unlockWithPassword(device(drive).backend, "pw");
      const { entries, unreadable } = await fresh.listDetailed("");
      assert.deepEqual(entries.map((entry) => entry.name), ["IMG (2).jpg", "IMG.jpg"], `lead ${lead}`);
      assert.deepEqual(unreadable, []);
      const contents = [read(await fresh.readFile("IMG.jpg")), read(await fresh.readFile("IMG (2).jpg"))];
      assert.deepEqual(contents.sort(), ["from a", "from b"]);
    }
  });

  it("files: with 'fail' one of the two is refused, large files included", async () => {
    for (const size of [10, 6 * MB]) {
      const drive = new FakeDrive();
      const a = await createVault(device(drive).backend);
      const b = await Vault.unlockWithPassword(device(drive).backend, "pw");
      const outcomes = await Promise.allSettled(
        [a, b].map((vault) => vault.writeStream("video.mp4", size, [randomBytes(size)])),
      );
      assert.deepEqual(outcomes.map((o) => o.status).sort(), ["fulfilled", "rejected"]);
      assert.ok(outcomes.some((o) => o.status === "rejected" && o.reason instanceof NameTakenError));
      const fresh = await Vault.unlockWithPassword(device(drive).backend, "pw");
      assert.deepEqual(await names(fresh), ["video.mp4"]);
      assert.equal((await fsck(fresh)).healthy, true);
    }
  });

  it("files: should there be two all the same, the older one is the file and the other is counted", async () => {
    const drive = new FakeDrive();
    const a = await createVault(device(drive).backend);
    await a.writeFile("IMG.jpg", text("older"));
    const original = blobs(drive).at(-1)!;
    await a.writeFile("seen.txt", text("another"));
    Object.assign(blobs(drive).at(-1)!, { name: original.name });
    const fresh = await Vault.unlockWithPassword(device(drive).backend, "pw");
    const { entries, unreadable } = await fresh.listDetailed("");
    assert.deepEqual(entries.map((entry) => entry.name), ["IMG.jpg"]);
    assert.equal(read(await fresh.readFile("IMG.jpg")), "older");
    assert.equal(unreadable.length, 1);
    assert.equal((await exportVault(fresh, () => {})).failures.length, 1);
    assert.deepEqual((await fsck(fresh)).findings.map((f) => f.kind), ["undecryptable-name"]);
  });
});

describe("the trash on Drive", () => {
  it("moves files by changing where they are, not by copying them", async () => {
    const drive = new FakeDrive();
    const vault = await createVault(device(drive).backend);
    await vault.writeFile("Trip/a.jpg", text("a"));
    const before = new Map(blobs(drive).map((file) => [file.id, file.name]));
    const { id } = await moveToTrash(vault, "Trip/a.jpg");
    assert.deepEqual(await names(vault, "Trip"), []);
    assert.deepEqual((await listTrash(vault)).map((entry) => entry.originalPath), ["Trip/a.jpg"]);
    assert.equal(blobs(drive).filter((file) => before.has(file.id) && before.get(file.id) !== file.name).length, 1);
    assert.equal(await restoreFromTrash(vault, id), "Trip/a.jpg");
    assert.equal(read(await vault.readFile("Trip/a.jpg")), "a");
  });
});

describe("the history Drive keeps of the vault file", () => {
  const opensAnyVersion = (drive: FakeDrive, password: string) =>
    drive.named("vault.obscura.json")[0]!.revisions.some(({ data }) => {
      const manifest = parseManifest(data);
      try {
        unlockWithPassword(manifest.keyWraps.find((wrap) => wrap.type === "password")!, manifest.vaultId, password);
        return true;
      } catch (error) {
        if (error instanceof UnlockError) return false;
        throw error;
      }
    });

  it("is no longer opened by the old password, phrase or passkey", async () => {
    for (const needsMark of [false, true]) {
      const drive = new FakeDrive();
      drive.deleteNeedsKeepForever = needsMark;
      const vault = await createVault(device(drive).backend);
      const [file] = drive.named("vault.obscura.json");
      assert.equal(await vault.changePassword("pw", "next", { params: FAST_ARGON2 }), false);
      assert.equal(opensAnyVersion(drive, "pw"), false);
      assert.equal(opensAnyVersion(drive, "next"), true);
      assert.equal((await vault.replaceRecovery()).oldVersionsRemain, false);
      assert.equal(file!.revisions.length, 1);
      await vault.addPasskey(new Uint8Array(32), "cred");
      const passkey = vault.manifest.keyWraps.find((wrap) => wrap.type === "passkey")!;
      assert.equal(await vault.revokeWrap(passkey.id), false);
      assert.equal(file!.revisions.length, 1);
      await Vault.unlockWithPassword(device(drive).backend, "next");
    }
  });

  it("does not undo the change when it cannot be removed, and is not kept quiet about", async () => {
    for (const [refuse, listed] of [
      [() => googleError(403, "insufficientFilePermissions"), true],
      [() => googleError(400, "badRequest"), true],
      [() => googleError(503, "backendError"), false],
    ] as const) {
      const drive = new FakeDrive();
      const vault = await createVault(device(drive).backend);
      drive.fault = ({ method, url }) =>
        url.pathname.includes("/revisions") && !(listed && method === "GET") ? refuse() : null;
      assert.equal(await vault.changePassword("pw", "next", { params: FAST_ARGON2 }), true);
      await Vault.unlockWithPassword(device(drive).backend, "next");
      assert.equal(opensAnyVersion(drive, "pw"), true);
    }
  });

  it("is left alone when Drive does not say which version is the current one", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive, {
      fetchImpl: async (url, init) => {
        const response = await drive.fetch(url, init);
        return url.includes("headRevisionId") ? new Response("{}", { status: 200 }) : response;
      },
    });
    const vault = await createVault(backend);
    await vault.changePassword("pw", "next", { params: FAST_ARGON2 });
    assert.equal(drive.named("vault.obscura.json")[0]!.revisions.length, 2);
  });
});

describe("remembering where things are", () => {
  it("saves the lookup after a listing, and still notices what another device did", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    await backend.put("d/AA/one/a.obs", text("first"));
    const other = device(drive).backend;
    await other.list("d/AA/one/");
    let before = drive.requestCount;
    assert.equal(read(await other.get("d/AA/one/a.obs")), "first");
    assert.equal(drive.requestCount - before, 1);

    await backend.put("d/AA/one/a.obs", text("changed in place"));
    assert.equal(read(await other.get("d/AA/one/a.obs")), "changed in place");
    await backend.delete("d/AA/one/a.obs");
    await backend.put("d/AA/one/a.obs", text("a new file"));
    assert.equal(read(await other.get("d/AA/one/a.obs")), "a new file");
    await backend.delete("d/AA/one/a.obs");
    assert.equal(await other.stat("d/AA/one/a.obs"), null);
    await assert.rejects(() => other.get("d/AA/one/a.obs"), NotFoundError);
  });

  it("does not take a vanished vault folder for an empty one", async () => {
    const drive = new FakeDrive();
    const { backend } = device(drive);
    const vault = await createVault(backend);
    const root = await backend.ensureRoot();
    await drive.fetch(`https://www.googleapis.com/drive/v3/files/${root}`, { method: "DELETE" });
    drive.fault = ({ url }) => (url.searchParams.get("q")?.includes(`'${root}' in parents`) ? googleError(404, "notFound") : null);
    await assert.rejects(() => Vault.inspect(backend), StorageUnavailableError);
    await assert.rejects(() => vault.writeFile("a.txt", text("a")), StorageUnavailableError);
  });
});
