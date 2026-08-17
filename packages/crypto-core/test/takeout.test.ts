import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  MemoryBackend,
  Vault,
  ZipReader,
  albumOf,
  bytesSource,
  emptyCheckpoint,
  entryKeyFor,
  importArchive,
  isMediaFile,
  loadState,
  matchSidecars,
  parseCheckpoint,
  parseSidecar,
  serializeCheckpoint,
  sidecarCandidates,
  vaultPathFor,
  type ImportedItem,
} from "../src/index.ts";
import { buildZip, sidecarJson, type FixtureEntry } from "./zip-fixture.ts";

const FAST_ARGON2 = { m: 1024, t: 1, p: 1 };
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function text(s: string): Uint8Array {
  return encoder.encode(s);
}

async function newVault() {
  const backend = new MemoryBackend();
  const { vault } = await Vault.create(backend, "pw", { argon2: FAST_ARGON2 });
  return vault;
}

async function readerFor(entries: FixtureEntry[]): Promise<ZipReader> {
  return ZipReader.open(bytesSource(await buildZip(entries)));
}

describe("media classification", () => {
  it("recognises photo and video extensions case-insensitively", () => {
    for (const name of ["IMG_0001.JPG", "clip.MP4", "raw.dng", "pic.heic", "x.webm"]) {
      assert.equal(isMediaFile(name), true, name);
    }
  });

  it("excludes sidecars and archive furniture", () => {
    for (const name of ["IMG_0001.JPG.json", "metadata.json", "archive_browser.html", "notes.txt"]) {
      assert.equal(isMediaFile(name), false, name);
    }
  });
});

describe("sidecarCandidates", () => {
  it("prefers the current supplemental-metadata name, then the legacy one", () => {
    const candidates = sidecarCandidates("IMG_0001.JPG");
    assert.equal(candidates[0], "IMG_0001.JPG.supplemental-metadata.json");
    assert.ok(candidates.includes("IMG_0001.JPG.json"));
  });

  it("moves the duplicate counter to the end, the way Takeout does", () => {
    // `IMG_0001(1).JPG` pairs with `IMG_0001.JPG(1).json` — not `IMG_0001(1).JPG.json`.
    assert.ok(sidecarCandidates("IMG_0001(1).JPG").includes("IMG_0001.JPG(1).json"));
  });

  it("falls back to the original for an edited copy", () => {
    const candidates = sidecarCandidates("IMG_0001-edited.JPG");
    assert.ok(candidates.includes("IMG_0001.JPG.supplemental-metadata.json"));
  });

  it("offers length-truncated forms for long names", () => {
    const long = "a-really-long-original-filename-from-a-phone-2019.jpg";
    const candidates = sidecarCandidates(long);
    assert.ok(candidates.some((c) => c.length <= 51 && c.endsWith(".json")));
    assert.ok(candidates.some((c) => c.length <= 46 && c.endsWith(".json")));
  });
});

describe("parseSidecar", () => {
  it("extracts capture time, people, and description", () => {
    const metadata = parseSidecar(
      sidecarJson("IMG_0001.JPG", { takenAt: 1_500_000_000, people: ["Sam"], description: "beach" }),
    );
    assert.equal(metadata.title, "IMG_0001.JPG");
    assert.equal(metadata.photoTakenTime, 1_500_000_000);
    assert.deepEqual(metadata.people, ["Sam"]);
    assert.equal(metadata.description, "beach");
  });

  it("treats a zeroed geoData as absent rather than as Null Island", () => {
    const metadata = parseSidecar(sidecarJson("IMG_0001.JPG"));
    assert.equal(metadata.geo, undefined);
  });

  it("keeps real coordinates", () => {
    const metadata = parseSidecar(sidecarJson("IMG_0001.JPG", { latitude: 45.5, longitude: -73.6 }));
    assert.deepEqual(metadata.geo, { latitude: 45.5, longitude: -73.6 });
  });

  it("returns an empty record for malformed JSON instead of throwing", () => {
    assert.deepEqual(parseSidecar("{not json"), {});
  });
});

describe("matchSidecars", () => {
  function jsonReader(reader: ZipReader) {
    return async (entry: Parameters<ZipReader["readEntry"]>[0]): Promise<string> =>
      decoder.decode(await reader.readEntry(entry));
  }

  it("matches exact, supplemental, duplicate-counter, and derived names", async () => {
    const reader = await readerFor([
      { name: "p/a.jpg", data: text("a") },
      { name: "p/a.jpg.json", data: text(sidecarJson("a.jpg")) },
      { name: "p/b.jpg", data: text("b") },
      { name: "p/b.jpg.supplemental-metadata.json", data: text(sidecarJson("b.jpg")) },
      { name: "p/c(1).jpg", data: text("c") },
      { name: "p/c.jpg(1).json", data: text(sidecarJson("c.jpg")) },
      { name: "p/d-edited.jpg", data: text("d") },
      { name: "p/d.jpg.json", data: text(sidecarJson("d.jpg")) },
    ]);

    const matches = await matchSidecars(reader.entries, jsonReader(reader));
    assert.equal(matches.get("p/a.jpg")?.name, "p/a.jpg.json");
    assert.equal(matches.get("p/b.jpg")?.name, "p/b.jpg.supplemental-metadata.json");
    assert.equal(matches.get("p/c(1).jpg")?.name, "p/c.jpg(1).json");
    assert.equal(matches.get("p/d-edited.jpg")?.name, "p/d.jpg.json");
  });

  it("falls back to the title field when the sidecar name was mangled beyond guessing", async () => {
    const reader = await readerFor([
      { name: "p/IMG_20190803_141516_HDR_burst_cover.jpg", data: text("x") },
      // A name no candidate rule would produce, but the title inside is authoritative.
      { name: "p/IMG_20190803_1415.mangled.json", data: text(sidecarJson("IMG_20190803_141516_HDR_burst_cover.jpg")) },
    ]);

    const matches = await matchSidecars(reader.entries, jsonReader(reader));
    assert.equal(matches.get("p/IMG_20190803_141516_HDR_burst_cover.jpg")?.name, "p/IMG_20190803_1415.mangled.json");
  });

  it("scopes matching to a directory so a name reused across years is not cross-wired", async () => {
    const reader = await readerFor([
      { name: "Photos from 2013/IMG_0001.JPG", data: text("old") },
      { name: "Photos from 2013/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt: 1_356_998_400 })) },
      { name: "Photos from 2019/IMG_0001.JPG", data: text("new") },
      { name: "Photos from 2019/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt: 1_546_300_800 })) },
    ]);

    const matches = await matchSidecars(reader.entries, jsonReader(reader));
    assert.equal(matches.get("Photos from 2013/IMG_0001.JPG")?.name, "Photos from 2013/IMG_0001.JPG.json");
    assert.equal(matches.get("Photos from 2019/IMG_0001.JPG")?.name, "Photos from 2019/IMG_0001.JPG.json");
  });
});

describe("albumOf", () => {
  it("treats year folders as not-an-album", () => {
    assert.equal(albumOf("Takeout/Google Photos/Photos from 2019/a.jpg", new Map()), null);
    assert.equal(albumOf("Takeout/Google Photos/Fotos von 2019/a.jpg", new Map()), null);
  });

  it("uses the folder name for an album", () => {
    assert.equal(albumOf("Takeout/Google Photos/Iceland/a.jpg", new Map()), "Iceland");
  });

  it("prefers the album's own metadata title", () => {
    const titles = new Map([["Takeout/Google Photos/Iceland", "Iceland 2019 🇮🇸"]]);
    assert.equal(albumOf("Takeout/Google Photos/Iceland/a.jpg", titles), "Iceland 2019 🇮🇸");
  });
});

describe("vaultPathFor", () => {
  it("files by capture date", () => {
    assert.equal(vaultPathFor("a.jpg", { photoTakenTime: 1_546_300_800 }, null), "Photos/2019/01/a.jpg");
  });

  it("falls back to the archive timestamp, then to undated", () => {
    assert.equal(vaultPathFor("a.jpg", {}, Date.UTC(2020, 5, 1)), "Photos/2020/06/a.jpg");
    assert.equal(vaultPathFor("a.jpg", {}, null), "Photos/undated/a.jpg");
  });
});

describe("checkpoints", () => {
  it("round-trips", () => {
    const checkpoint = emptyCheckpoint();
    checkpoint.hashes.add("abc");
    checkpoint.entries.add(entryKeyFor("part1", "a.jpg"));
    const restored = parseCheckpoint(serializeCheckpoint(checkpoint));
    assert.ok(restored.hashes.has("abc"));
    assert.ok(restored.entries.has(entryKeyFor("part1", "a.jpg")));
  });

  it("degrades to empty rather than blocking an import", () => {
    const restored = parseCheckpoint("{{{corrupt");
    assert.equal(restored.hashes.size, 0);
  });
});

describe("importArchive", () => {
  it("imports media, files it by capture date, and preserves sidecar metadata", async () => {
    const vault = await newVault();
    const zip = await buildZip([
      { name: "Takeout/Google Photos/Photos from 2019/IMG_0001.JPG", data: text("photo-one") },
      {
        name: "Takeout/Google Photos/Photos from 2019/IMG_0001.JPG.json",
        data: text(sidecarJson("IMG_0001.JPG", { takenAt: 1_546_300_800, latitude: 45.5, longitude: -73.6 })),
      },
      { name: "Takeout/archive_browser.html", data: text("<html>") },
    ]);

    const index: ImportedItem[] = [];
    const summary = await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), index);

    assert.equal(summary.imported, 1);
    assert.equal(summary.failed, 0);
    assert.equal(index[0]!.vaultPath, "Photos/2019/01/IMG_0001.JPG");
    assert.deepEqual(index[0]!.metadata.geo, { latitude: 45.5, longitude: -73.6 });
    assert.equal(decoder.decode(await vault.readFile("Photos/2019/01/IMG_0001.JPG")), "photo-one");
  });

  it("deduplicates the album copy and records album membership instead", async () => {
    const vault = await newVault();
    const bytes = text("the-same-photo-bytes");
    const zip = await buildZip([
      { name: "Takeout/Google Photos/Photos from 2019/IMG_0001.JPG", data: bytes },
      { name: "Takeout/Google Photos/Photos from 2019/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt: 1_546_300_800 })) },
      { name: "Takeout/Google Photos/Iceland/IMG_0001.JPG", data: bytes },
      { name: "Takeout/Google Photos/Iceland/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt: 1_546_300_800 })) },
    ]);

    const index: ImportedItem[] = [];
    const summary = await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), index);

    // Uploading the album copy again would triple a real library's storage cost.
    assert.equal(summary.imported, 1);
    assert.equal(summary.duplicates, 1);
    assert.equal(index.length, 1);
    assert.deepEqual(index[0]!.albums, ["Iceland"]);
  });

  it("resumes without re-uploading anything", async () => {
    const vault = await newVault();
    const zip = await buildZip([
      { name: "p/a.jpg", data: text("a") },
      { name: "p/b.jpg", data: text("b") },
    ]);

    const checkpoint = emptyCheckpoint();
    const index: ImportedItem[] = [];
    const first = await importArchive(vault, bytesSource(zip), "part1", checkpoint, index);
    assert.equal(first.imported, 2);

    const second = await importArchive(vault, bytesSource(zip), "part1", checkpoint, index);
    assert.equal(second.imported, 0);
    assert.equal(second.skipped, 2);
    assert.equal(index.length, 2);
  });

  it("resumes from state persisted inside the vault, not from browser storage", async () => {
    const vault = await newVault();
    const zip = await buildZip([{ name: "p/a.jpg", data: text("a") }]);
    await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), []);

    // A different session, with nothing in memory — the state comes back out of the vault.
    const { checkpoint, index } = await loadState(vault);
    assert.equal(index.length, 1);
    const resumed = await importArchive(vault, bytesSource(zip), "part1", checkpoint, index);
    assert.equal(resumed.imported, 0);
    assert.equal(resumed.skipped, 1);
  });

  it("records a corrupt item as a failure and leaves it retryable", async () => {
    const vault = await newVault();
    const zip = await buildZip([
      { name: "p/good.jpg", data: text("good") },
      { name: "p/bad.jpg", data: text("bad"), badCrc: true },
    ]);

    const checkpoint = emptyCheckpoint();
    const summary = await importArchive(vault, bytesSource(zip), "part1", checkpoint, []);

    assert.equal(summary.imported, 1);
    assert.equal(summary.failed, 1);
    assert.match(summary.failures[0]!.reason, /CRC/);
    // Not checkpointed: a later run with a re-downloaded archive must try it again.
    assert.equal(checkpoint.entries.has(entryKeyFor("part1", "p/bad.jpg")), false);
    assert.equal(checkpoint.entries.has(entryKeyFor("part1", "p/good.jpg")), true);
  });

  it("does not clobber a different photo that shares a name and month", async () => {
    const vault = await newVault();
    const takenAt = 1_546_300_800;
    const zip = await buildZip([
      { name: "Photos from 2019/IMG_0001.JPG", data: text("first") },
      { name: "Photos from 2019/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt })) },
      { name: "Iceland/IMG_0001.JPG", data: text("a different photo, same name") },
      { name: "Iceland/IMG_0001.JPG.json", data: text(sidecarJson("IMG_0001.JPG", { takenAt })) },
    ]);

    const index: ImportedItem[] = [];
    const summary = await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), index);

    assert.equal(summary.imported, 2);
    assert.equal(summary.duplicates, 0);
    assert.deepEqual(
      index.map((item) => item.vaultPath).sort(),
      ["Photos/2019/01/IMG_0001 (2).JPG", "Photos/2019/01/IMG_0001.JPG"],
    );
    assert.equal(decoder.decode(await vault.readFile("Photos/2019/01/IMG_0001.JPG")), "first");
  });

  it("counts items that arrived without any metadata", async () => {
    const vault = await newVault();
    const zip = await buildZip([{ name: "p/orphan.jpg", data: text("x") }]);
    const summary = await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), []);
    assert.equal(summary.imported, 1);
    assert.equal(summary.withoutMetadata, 1);
  });

  it("reports progress as it goes", async () => {
    const vault = await newVault();
    const zip = await buildZip([
      { name: "p/a.jpg", data: text("a") },
      { name: "p/b.jpg", data: text("b") },
    ]);

    const seen: number[] = [];
    await importArchive(vault, bytesSource(zip), "part1", emptyCheckpoint(), [], {
      onProgress: (progress) => {
        assert.equal(progress.total, 2);
        seen.push(progress.processed);
      },
    });
    assert.deepEqual(seen, [1, 2]);
  });
});
