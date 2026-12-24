/**
 * Google Takeout importer.
 *
 * Takeout is the only viable path for a large existing Google Photos library: the Photos API can no
 * longer enumerate a user's own library (docs/RESEARCH.md §2), and the Picker tops out at what a
 * person is willing to tap. So the import path is: request an archive, drop the `.zip` files here,
 * and the browser encrypts every item client-side before it goes anywhere.
 *
 * Three things about Takeout archives shape this code, and each one is a trap:
 *
 *  1. **Metadata lives in sidecar JSON, not in the media.** Google strips or rewrites EXIF on
 *     export. If you import only the `.jpg` files you silently lose capture dates, GPS, faces, and
 *     descriptions — and nobody notices until years later. The sidecars are the point.
 *
 *  2. **Sidecar filenames are mangled** — truncated to a length cap, `(1)` moved to a different
 *     position, and renamed to `.supplemental-metadata.json` at some point in 2024. Matching by
 *     constructed name alone loses a meaningful fraction of a real library, so this falls back to
 *     matching on the `title` field inside the JSON, which is authoritative.
 *
 *  3. **Album folders duplicate the media bytes.** A photo in three albums appears four times. A
 *     naive importer triples someone's storage bill, so items are deduplicated by content hash and
 *     album membership is recorded as metadata instead.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { fromUtf8, toHex, utf8 } from "./encoding.ts";
import { FormatError, IntegrityError, stopsTheBatch } from "./errors.ts";
import type { ByteStream } from "./types.ts";
import { INTERNAL_DIR, type Vault } from "./vault.ts";
import { ZipReader, type ByteSource, type ZipEntry } from "./zip.ts";

/** Where imported media lands inside the vault. */
export const TAKEOUT_ROOT = "Photos";
/** Vault-internal bookkeeping. Leading dot keeps it out of the way in a file browser. */
export const TAKEOUT_STATE_DIR = `${INTERNAL_DIR}/takeout`;
export const MEDIA_INDEX_DIR = `${INTERNAL_DIR}/index`;

const MEDIA_EXTENSIONS = new Set([
  "jpg", "jpeg", "png", "gif", "webp", "heic", "heif", "avif", "tif", "tiff", "bmp", "raw",
  "dng", "cr2", "cr3", "nef", "arw", "orf", "rw2", "raf", "srw", "pef",
  "mp4", "mov", "m4v", "avi", "mkv", "webm", "3gp", "mpg", "mpeg", "mts", "m2ts", "wmv",
]);

/**
 * Suffixes Google appends to derived copies. These share the original's sidecar, so the matcher
 * strips them before looking for metadata. The list is localised in real exports — `-bearbeitet` is
 * the German `-edited` — which is why matching falls back to the JSON `title` field.
 */
const DERIVED_SUFFIXES = [
  "-edited", "-bearbeitet", "-modifié", "-modificato", "-editado", "-bewerkt", "-redigerad",
  "-effects", "-smile", "-mix", "-collage", "-animation", "-pano", "-EFFECTS", "-COLLAGE",
];

/** Observed caps on the length of a generated sidecar filename, newest export format first. */
const SIDECAR_NAME_CAPS = [51, 46];

export interface TakeoutGeo {
  latitude: number;
  longitude: number;
  altitude?: number;
}

/** The subset of a Takeout sidecar worth preserving. */
export interface TakeoutMetadata {
  title?: string;
  description?: string;
  /** Epoch seconds. The capture time, not the upload time — this is the one users care about. */
  photoTakenTime?: number;
  creationTime?: number;
  geo?: TakeoutGeo;
  people?: string[];
  favorited?: boolean;
}

export interface ImportedItem {
  /** Path inside the vault. */
  vaultPath: string;
  /** Original path inside the archive, for support questions and re-import diagnosis. */
  archivePath: string;
  size: number;
  sha256: string;
  metadata: TakeoutMetadata;
  /** Albums this item appeared in, across every archive part. */
  albums: string[];
  /** True when the item was found again in an album folder and not re-uploaded. */
  duplicate: boolean;
}

export type SkipReason =
  | "not-media"
  | "already-imported"
  | "duplicate"
  | "too-large"
  | "unreadable";

export interface ImportProgress {
  archive: string;
  entry: string;
  processed: number;
  total: number;
  imported: number;
  skipped: number;
  failed: number;
}

export interface ImportSummary {
  imported: number;
  duplicates: number;
  skipped: number;
  failed: number;
  /** Entries that could not be imported, with the reason. Surfaced, never swallowed. */
  failures: { entry: string; reason: string }[];
  /** Media items whose sidecar could not be located at all. */
  withoutMetadata: number;
  /** True when the run was stopped before the end of the archive. */
  stopped: boolean;
}

// ── sidecar name matching ───────────────────────────────────────────────────────────────────────

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

export function isMediaFile(name: string): boolean {
  return MEDIA_EXTENSIONS.has(extensionOf(name));
}

function stripDerivedSuffix(fileName: string): string | null {
  const dot = fileName.lastIndexOf(".");
  const stem = dot < 0 ? fileName : fileName.slice(0, dot);
  const ext = dot < 0 ? "" : fileName.slice(dot);
  for (const suffix of DERIVED_SUFFIXES) {
    if (stem.toLowerCase().endsWith(suffix.toLowerCase())) {
      return stem.slice(0, stem.length - suffix.length) + ext;
    }
  }
  return null;
}

/**
 * Truncate a generated sidecar name to a cap, the way Takeout does.
 *
 * The cap applies to the whole filename including `.json`, which is why long names come back as
 * `…jpg.supplemental-met.json` — the *suffix* is what gets eaten.
 */
function truncated(name: string, cap: number): string | null {
  if (name.length <= cap) return null;
  return `${name.slice(0, cap - ".json".length)}.json`;
}

/**
 * Every sidecar filename Takeout might have produced for a media file, best guess first.
 *
 * Derived from observed export behaviour rather than from documentation — Google publishes no
 * specification for this. `matchSidecars` therefore treats a miss here as normal and falls back to
 * the `title` field.
 */
export function sidecarCandidates(fileName: string): string[] {
  const candidates: string[] = [];
  const push = (name: string) => {
    if (!candidates.includes(name)) candidates.push(name);
    for (const cap of SIDECAR_NAME_CAPS) {
      const short = truncated(name, cap);
      if (short && !candidates.includes(short)) candidates.push(short);
    }
  };

  push(`${fileName}.supplemental-metadata.json`);
  push(`${fileName}.json`);

  // `IMG_0001(1).JPG` pairs with `IMG_0001.JPG(1).json` — the duplicate counter migrates from the
  // stem to the very end. This is the single most common reason a naive matcher misses.
  const duplicate = /^(.*)\((\d+)\)(\.[^.]*)$/.exec(fileName);
  if (duplicate) {
    const [, stem, counter, ext] = duplicate as unknown as [string, string, string, string];
    push(`${stem}${ext}(${counter}).json`);
    push(`${stem}${ext}.supplemental-metadata(${counter}).json`);
  }

  const original = stripDerivedSuffix(fileName);
  if (original) for (const candidate of sidecarCandidates(original)) push(candidate);

  return candidates;
}

function parseTimestamp(node: unknown): number | undefined {
  if (!node || typeof node !== "object") return undefined;
  const raw = (node as { timestamp?: unknown }).timestamp;
  if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
  if (typeof raw === "number") return raw;
  return undefined;
}

/**
 * `JSON.parse` on valid JSON that is not an object.
 *
 * `"null"`, `"[]"`, and `"42"` all parse successfully and then explode on the first property read.
 * Every parser in this file takes input from a downloaded archive, so all of them go through here.
 */
function parseObject(json: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(json);
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Parse a Takeout sidecar. Unknown or malformed fields are dropped, never fatal. */
export function parseSidecar(json: string): TakeoutMetadata {
  const root = parseObject(json);
  if (!root) return {};

  const metadata: TakeoutMetadata = {};
  if (typeof root.title === "string") metadata.title = root.title;
  if (typeof root.description === "string" && root.description) {
    metadata.description = root.description;
  }
  metadata.photoTakenTime = parseTimestamp(root.photoTakenTime);
  metadata.creationTime = parseTimestamp(root.creationTime);
  if (typeof root.favorited === "boolean") metadata.favorited = root.favorited;

  // `geoData` is zeroed for items with no location; `geoDataExif` sometimes still has it. Taking
  // the first non-zero pair avoids importing a library where every photo claims to be at Null
  // Island, which is what happens if you trust geoData blindly.
  for (const key of ["geoData", "geoDataExif"]) {
    const geo = root[key] as { latitude?: unknown; longitude?: unknown; altitude?: unknown } | undefined;
    if (!geo || typeof geo.latitude !== "number" || typeof geo.longitude !== "number") continue;
    if (geo.latitude === 0 && geo.longitude === 0) continue;
    metadata.geo = { latitude: geo.latitude, longitude: geo.longitude };
    if (typeof geo.altitude === "number" && geo.altitude !== 0) metadata.geo.altitude = geo.altitude;
    break;
  }

  if (Array.isArray(root.people)) {
    // Elements may be null or a bare string in hand-edited or partially-written sidecars, so the
    // shape of each element is checked rather than assumed.
    const names = root.people
      .map((person) =>
        person && typeof person === "object" ? (person as { name?: unknown }).name : undefined,
      )
      .filter((name): name is string => typeof name === "string");
    if (names.length > 0) metadata.people = names;
  }

  return metadata;
}

/** Album title for a folder, read from its own metadata file. */
export function parseAlbumTitle(json: string): string | null {
  const root = parseObject(json);
  return root && typeof root.title === "string" ? root.title : null;
}

/**
 * Join parts into a composite map key.
 *
 * NUL is the separator because it is the one byte that cannot occur in a path or a filename on any
 * platform. A space would collide: directory `a/b c` + title `d` and directory `a/b` + title `c d`
 * would produce the same key, and the second photo would silently inherit the first one's metadata.
 */
const KEY_SEPARATOR = String.fromCharCode(0);

function keyOf(...parts: string[]): string {
  return parts.join(KEY_SEPARATOR);
}

/** The checkpoint key for one entry of one archive. Exported so tests assert against the real key. */
export function entryKeyFor(archiveName: string, entryName: string): string {
  return keyOf(archiveName, entryName);
}

function directoryOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? "" : path.slice(0, slash);
}

function baseNameOf(path: string): string {
  const slash = path.lastIndexOf("/");
  return slash < 0 ? path : path.slice(slash + 1);
}

/**
 * Pair media entries with their sidecar entries.
 *
 * Two passes, because neither alone is sufficient: constructed names handle the common case without
 * reading anything, and the `title` index catches the mangled remainder. Matching is scoped to a
 * directory — the same filename recurs across year folders and albums, and a global index would
 * cheerfully attach 2013's metadata to a 2019 photo.
 */
export async function matchSidecars(
  entries: ZipEntry[],
  readJson: (entry: ZipEntry) => Promise<string>,
): Promise<Map<string, ZipEntry>> {
  const byPath = new Map<string, ZipEntry>();
  for (const entry of entries) if (!entry.isDirectory) byPath.set(entry.name, entry);

  const media = entries.filter((entry) => !entry.isDirectory && isMediaFile(entry.name));
  const matches = new Map<string, ZipEntry>();
  const claimed = new Set<string>();

  for (const item of media) {
    const dir = directoryOf(item.name);
    for (const candidate of sidecarCandidates(baseNameOf(item.name))) {
      const sidecar = byPath.get(dir ? `${dir}/${candidate}` : candidate);
      if (sidecar) {
        matches.set(item.name, sidecar);
        claimed.add(sidecar.name);
        break;
      }
    }
  }

  const unmatched = media.filter((item) => !matches.has(item.name));
  if (unmatched.length === 0) return matches;

  // Fallback: index the leftover sidecars by their `title`, which is the real filename Google
  // recorded, unmangled. Only the directories that still need it are read.
  const needyDirectories = new Set(unmatched.map((item) => directoryOf(item.name)));
  const titleIndex = new Map<string, ZipEntry>();
  for (const entry of entries) {
    if (entry.isDirectory || !entry.name.endsWith(".json")) continue;
    if (claimed.has(entry.name)) continue;
    const dir = directoryOf(entry.name);
    if (!needyDirectories.has(dir)) continue;
    try {
      const title = (JSON.parse(await readJson(entry)) as { title?: unknown }).title;
      if (typeof title === "string") titleIndex.set(keyOf(dir, title), entry);
    } catch {
      // A metadata file we cannot parse is not an error worth failing an import over.
    }
  }

  for (const item of unmatched) {
    const dir = directoryOf(item.name);
    const name = baseNameOf(item.name);
    const sidecar =
      titleIndex.get(keyOf(dir, name)) ??
      // A derived copy carries the original's title.
      (stripDerivedSuffix(name) ? titleIndex.get(keyOf(dir, stripDerivedSuffix(name) as string)) : undefined);
    if (sidecar) matches.set(item.name, sidecar);
  }

  return matches;
}

/**
 * Album name for an archive path, or null for the year folders.
 *
 * Takeout uses `Takeout/Google Photos/<folder>/…`, where `<folder>` is either `Photos from 2019`
 * (localised) or an album title. Album membership is recovered from the folder name because the
 * per-item JSON does not carry it.
 */
export function albumOf(archivePath: string, albumTitles: Map<string, string>): string | null {
  const dir = directoryOf(archivePath);
  const known = albumTitles.get(dir);
  if (known) return known;
  const folder = baseNameOf(dir);
  // "Photos from 2019" and its translations all end in a bare year.
  if (/\b(19|20)\d{2}$/.test(folder)) return null;
  return folder || null;
}

// ── checkpointing ───────────────────────────────────────────────────────────────────────────────

/**
 * Resumable import state.
 *
 * A 200 GB import will be interrupted — closed tab, dead laptop, expired token. Without this the
 * user starts over, and re-uploading 200 GB is not a recoverable UX. Keyed by content hash rather
 * than by archive path so that re-downloading Takeout (which renumbers the parts) still resumes.
 */
export interface TakeoutCheckpoint {
  /** Content hashes already stored. */
  hashes: Set<string>;
  /** Archive entry paths already processed, including skips. */
  entries: Set<string>;
}

export function emptyCheckpoint(): TakeoutCheckpoint {
  return { hashes: new Set(), entries: new Set() };
}

export function serializeCheckpoint(checkpoint: TakeoutCheckpoint): string {
  return JSON.stringify({
    version: 1,
    hashes: [...checkpoint.hashes],
    entries: [...checkpoint.entries],
  });
}

export function parseCheckpoint(json: string): TakeoutCheckpoint {
  return checkpointFrom(parseObject(json));
}

function checkpointFrom(root: Record<string, unknown> | null): TakeoutCheckpoint {
  // A corrupt checkpoint must not block an import. Worst case the user re-uploads; the content-hash
  // check still prevents duplicates from landing in the vault.
  if (!root) return emptyCheckpoint();
  return {
    hashes: new Set(Array.isArray(root.hashes) ? (root.hashes as string[]) : []),
    entries: new Set(Array.isArray(root.entries) ? (root.entries as string[]) : []),
  };
}

// ── import driver ───────────────────────────────────────────────────────────────────────────────

export interface ImportOptions {
  /** Refuse entries above this size. No limit by default: long videos are streamed, not held in memory. */
  maxItemBytes?: number;
  /** Flush the checkpoint and index every N items. Default 25. */
  flushEvery?: number;
  onProgress?: (progress: ImportProgress) => void;
  onSkip?: (entry: string, reason: SkipReason) => void;
  /** Stop between items. Everything imported so far is kept and a later run carries on from there. */
  signal?: { aborted: boolean };
}

/** Items up to this size are held in memory for a moment. Larger ones are read twice instead. */
const HOLD_BYTES = 16 * 1024 * 1024;

async function hashOf(source: ByteStream): Promise<string> {
  const hash = sha256.create();
  for await (const part of source) hash.update(part);
  return toHex(hash.digest());
}

/** Vault path for an item: `Photos/YYYY/MM/name`, or `Photos/undated/name`. */
export function vaultPathFor(fileName: string, metadata: TakeoutMetadata, fallbackMs: number | null): string {
  const seconds = metadata.photoTakenTime ?? metadata.creationTime;
  const date = seconds !== undefined ? new Date(seconds * 1000) : fallbackMs !== null ? new Date(fallbackMs) : null;
  if (!date || Number.isNaN(date.getTime())) return `${TAKEOUT_ROOT}/undated/${fileName}`;
  const year = date.getUTCFullYear().toString().padStart(4, "0");
  const month = (date.getUTCMonth() + 1).toString().padStart(2, "0");
  return `${TAKEOUT_ROOT}/${year}/${month}/${fileName}`;
}

/**
 * Import one Takeout archive into an unlocked vault.
 *
 * Ordering that matters: an item is recorded in the checkpoint only *after* `writeFile` resolves.
 * Recording first would mean an interrupted upload is remembered as done, and the photo is silently
 * missing from the vault forever — the failure mode nobody checks for.
 *
 * One bad item is counted and skipped. A vault that was locked, or storage that is gone, ends the run with
 * that error instead: every later item would fail for the same reason, and none of them would be at fault.
 */
export async function importArchive(
  vault: Vault,
  source: ByteSource,
  archiveName: string,
  checkpoint: TakeoutCheckpoint,
  index: ImportedItem[],
  options: ImportOptions = {},
): Promise<ImportSummary> {
  const maxItemBytes = options.maxItemBytes ?? Number.POSITIVE_INFINITY;
  const flushEvery = options.flushEvery ?? 25;

  const zip = await ZipReader.open(source);
  const summary: ImportSummary = {
    imported: 0,
    duplicates: 0,
    skipped: 0,
    failed: 0,
    failures: [],
    withoutMetadata: 0,
    stopped: false,
  };

  const albumTitles = new Map<string, string>();
  for (const entry of zip.entries) {
    const name = baseNameOf(entry.name);
    if (name !== "metadata.json" && name !== "album-metadata.json") continue;
    const title = parseAlbumTitle(fromUtf8(await zip.readEntry(entry)));
    if (title) albumTitles.set(directoryOf(entry.name), title);
  }

  const sidecars = await matchSidecars(zip.entries, async (entry) =>
    fromUtf8(await zip.readEntry(entry, { maxBytes: 4 * 1024 * 1024 })),
  );

  const media = zip.entries.filter((entry) => !entry.isDirectory && isMediaFile(entry.name));
  const byHash = new Map<string, ImportedItem>();
  for (const item of index) byHash.set(item.sha256, item);

  let processed = 0;
  let sinceFlush = 0;

  for (const entry of media) {
    if (options.signal?.aborted) {
      summary.stopped = true;
      break;
    }
    processed++;
    const entryKey = entryKeyFor(archiveName, entry.name);

    options.onProgress?.({
      archive: archiveName,
      entry: entry.name,
      processed,
      total: media.length,
      imported: summary.imported,
      skipped: summary.skipped,
      failed: summary.failed,
    });

    if (checkpoint.entries.has(entryKey)) {
      summary.skipped++;
      options.onSkip?.(entry.name, "already-imported");
      continue;
    }
    if (entry.uncompressedSize > maxItemBytes) {
      summary.skipped++;
      summary.failures.push({
        entry: entry.name,
        reason: `${entry.uncompressedSize} bytes exceeds the ${maxItemBytes}-byte per-item limit`,
      });
      options.onSkip?.(entry.name, "too-large");
      continue;
    }

    try {
      const size = entry.uncompressedSize;
      const bytes = size <= HOLD_BYTES ? await zip.readEntry(entry) : null;
      const hash = await hashOf(bytes ? [bytes] : zip.streamEntry(entry));
      const album = albumOf(entry.name, albumTitles);

      // Album folders repeat the same bytes. Record the membership, skip the upload.
      const existing = byHash.get(hash);
      if (existing || checkpoint.hashes.has(hash)) {
        if (existing && album && !existing.albums.includes(album)) existing.albums.push(album);
        checkpoint.entries.add(entryKey);
        summary.duplicates++;
        options.onSkip?.(entry.name, "duplicate");
        continue;
      }

      const sidecar = sidecars.get(entry.name);
      const metadata = sidecar ? parseSidecar(fromUtf8(await zip.readEntry(sidecar))) : {};
      if (!sidecar) summary.withoutMetadata++;

      const fileName = metadata.title && !metadata.title.includes("/") ? metadata.title : baseNameOf(entry.name);
      const wanted = vaultPathFor(fileName, metadata, entry.modifiedAt);
      // Progress is saved every few items, so a run that was cut off has stored more than it remembers. The
      // file is already there then, and storing it again would leave the photo in the vault twice.
      const vaultPath = (await holdsSameFile(vault, wanted, size, hash))
        ? wanted
        : bytes
          ? await vault.writeFile(wanted, bytes, "rename")
          : await vault.writeStream(wanted, size, zip.streamEntry(entry), "rename");

      const record: ImportedItem = {
        vaultPath,
        archivePath: entry.name,
        size,
        sha256: hash,
        metadata,
        albums: album ? [album] : [],
        duplicate: false,
      };
      index.push(record);
      byHash.set(hash, record);
      checkpoint.hashes.add(hash);
      checkpoint.entries.add(entryKey);
      summary.imported++;

      if (++sinceFlush >= flushEvery) {
        await saveState(vault, checkpoint, index);
        sinceFlush = 0;
      }
    } catch (error) {
      if (stopsTheBatch(error)) throw error;
      // One corrupt or unreadable item must not abort a multi-hour import. It is counted, named,
      // and left out of the checkpoint so a later run retries it.
      summary.failed++;
      summary.failures.push({
        entry: entry.name,
        reason: error instanceof Error ? error.message : "unreadable",
      });
      options.onSkip?.(entry.name, "unreadable");
    }
  }

  await saveState(vault, checkpoint, index);
  return summary;
}

/** Whether the vault already has exactly this file at this path. Reads it only when the size matches. */
async function holdsSameFile(vault: Vault, path: string, size: number, hash: string): Promise<boolean> {
  if (!(await vault.exists(path))) return false;
  try {
    if ((await vault.sizeOf(path)) !== size) return false;
    const stored = sha256.create();
    await vault.readStream(path, (part) => void stored.update(part));
    return toHex(stored.digest()) === hash;
  } catch (error) {
    if (isDamaged(error)) return false; // the one that is there is broken, so this copy is wanted
    throw error;
  }
}

function isDamaged(error: unknown): boolean {
  return error instanceof IntegrityError || error instanceof FormatError;
}

export const CHECKPOINT_PATH = `${TAKEOUT_STATE_DIR}/checkpoint.json`;
export const INDEX_PATH = `${MEDIA_INDEX_DIR}/media.json`;

/**
 * Persist import state inside the vault itself — encrypted like everything else.
 *
 * It belongs in the vault rather than in browser storage so that resuming works from a different
 * machine, and so that the index of "what is in here, taken when, at what coordinates" is never
 * readable by the storage provider. That index is arguably more sensitive than the photos.
 */
export async function saveState(
  vault: Vault,
  checkpoint: TakeoutCheckpoint,
  index: ImportedItem[],
): Promise<void> {
  // Replaced on purpose: these two files are state, not something a person stored.
  await vault.writeFile(CHECKPOINT_PATH, utf8(serializeCheckpoint(checkpoint)), "replace");
  await vault.writeFile(INDEX_PATH, utf8(JSON.stringify({ version: 1, items: index })), "replace");
}

/**
 * Read one state file: null when there is none, and null when it is damaged, after moving it aside.
 *
 * Any other failure is passed on. A read that failed used to count as "no state yet", and the next save then
 * replaced the index of a whole library with an empty one. A damaged index is kept too, because the places
 * and people in it come from sidecar files that may be long gone.
 */
async function readState(vault: Vault, path: string): Promise<Record<string, unknown> | null> {
  if (!(await vault.exists(path))) return null;
  let bytes: Uint8Array = new Uint8Array(0);
  try {
    bytes = await vault.readFile(path);
  } catch (error) {
    if (!isDamaged(error)) throw error;
  }
  const state = parseObject(new TextDecoder().decode(bytes));
  if (state) return state;
  await vault.moveFile(path, path.replace(/\.json$/, ".damaged.json"), "rename");
  return null;
}

export async function loadState(
  vault: Vault,
): Promise<{ checkpoint: TakeoutCheckpoint; index: ImportedItem[] }> {
  const checkpoint = checkpointFrom(await readState(vault, CHECKPOINT_PATH));
  const items = (await readState(vault, INDEX_PATH))?.items;
  return { checkpoint, index: Array.isArray(items) ? (items as ImportedItem[]) : [] };
}
