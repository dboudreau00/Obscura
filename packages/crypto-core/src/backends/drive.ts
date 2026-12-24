/**
 * Google Drive storage backend.
 *
 * Scope: `https://www.googleapis.com/auth/drive.file` **only**. It is non-restricted (no annual CASA
 * assessment) and covers files this app creates plus files the user hands it via Google Picker.
 * Never widen it — see docs/RESEARCH.md §1.2.
 *
 * Drive has no real directory semantics; folders are just files with a folder MIME type, addressed
 * by opaque `fileId`. So the flat OBSCURA-1 paths (`d/AB/CDEF…/name.obs`) are mapped onto a lazily
 * created folder hierarchy, with a path→fileId cache, because folder lookups otherwise dominate
 * latency on every single read.
 *
 * Two things about Drive shape the rest of this file:
 *
 *  - **Requests fail in passing all the time**: rate limits, 5xx answers, dropped connections. Every request
 *    goes through {@link GoogleDriveBackend.request}, which waits and tries again. That is only safe because
 *    every request can be repeated: new files get an id that was reserved beforehand, so a second attempt at
 *    creating one answers "exists already" instead of making a copy.
 *  - **Names are not unique.** Two devices that create `d/AB` in the same second get two folders called `AB`,
 *    and Drive promises no order when it lists them. The oldest one is the one everybody uses, and reading
 *    looks into all of them, so that nothing stored in the other is out of sight.
 *
 * `fetch` is injected rather than imported so the whole adapter is testable against a fake Drive
 * without network access or credentials.
 */

import { collect } from "../backend.ts";
import {
  NotFoundError,
  ObscuraError,
  SignInRequiredError,
  StorageFullError,
  StorageUnavailableError,
} from "../errors.ts";
import type { ByteStream, StorageBackend, StoredObject } from "../types.ts";

const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Opaque to Drive; keeps our blobs from being previewed or transcoded by anything. */
const BLOB_MIME = "application/octet-stream";
const MANIFEST_NAME = "vault.obscura.json";
const FILE_FIELDS = "id,name,mimeType,parents,size,createdTime,modifiedTime";

/** Above this, use a resumable session so a dropped connection can continue. */
const RESUMABLE_THRESHOLD = 5 * 1024 * 1024;
/** Sent per request of a resumable session. Google takes multiples of 256 KiB only. */
const PART_BYTES = 8 * 1024 * 1024;
/** Attempts at one request: the first and five more, about half a minute of waiting in all. */
const MAX_ATTEMPTS = 6;
/** Longest wait between two attempts, unless Google asks for longer. */
const MAX_WAIT_MS = 32_000;
/** Longest wait that Google can ask for. Beyond this it is better to say so than to sit there. */
const MAX_RETRY_AFTER_MS = 120_000;
/** Folder levels above the entries of a vault directory: `d`, `AB`, `CDEF…`. */
const DIRECTORY_DEPTH = 3;

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/**
 * `fetch` accepts a Uint8Array body at runtime, but TypeScript's `BodyInit` rejects
 * `Uint8Array<ArrayBufferLike>` because it cannot prove the buffer is not shared. Copying to
 * satisfy the type would double peak memory on large video uploads, so assert instead.
 */
function asBody(data: Uint8Array): BodyInit {
  return data as unknown as BodyInit;
}

export interface GoogleDriveBackendOptions {
  /**
   * An OAuth access token, called per request.
   *
   * `rejected` is the token Google has just refused, usually because its hour is over. Answer with a new one
   * and the request that failed is repeated, in the middle of an upload as well; that may take as long as
   * the person needs to sign in. Answer with the same one, or throw, and the operation ends.
   */
  getAccessToken: (rejected?: string) => Promise<string>;
  /** fileId of the vault root folder, from an earlier {@link GoogleDriveBackend.ensureRoot}. */
  rootFolderId?: string;
  fetchImpl?: FetchLike;
  /** Name of the root folder to look for or create when `rootFolderId` is not supplied. */
  rootFolderName?: string;
  /** Replaced by tests, which have no time to wait. */
  sleep?: (ms: number) => Promise<void>;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  parents?: string[];
  size?: string;
  createdTime?: string;
  modifiedTime?: string;
}

type Read<T> = (response: Response) => Promise<T>;

const readJson = async <T>(response: Response): Promise<T> => (await response.json()) as T;
const readBytes = async (response: Response): Promise<Uint8Array> => new Uint8Array(await response.arrayBuffer());
const readNothing = async (response: Response): Promise<void> => void (await response.arrayBuffer());

/** Drive query strings are single-quoted; an unescaped quote in a name would break the query. */
function quoted(value: string): string {
  return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
}

function inAnyOf(parents: string[]): string {
  return `(${parents.map((id) => `${quoted(id)} in parents`).join(" or ")})`;
}

/** The oldest first, and by id when two were created in the same instant: the same order on every device. */
function byAge(a: DriveFile, b: DriveFile): number {
  const [x, y] = [a.createdTime ?? "", b.createdTime ?? ""];
  if (x !== y) return x < y ? -1 : 1;
  return a.id < b.id ? -1 : 1;
}

/** The machine-readable reason in a Drive error, or an empty string. */
async function reasonOf(response: Response): Promise<string> {
  try {
    const { error } = (await response.json()) as {
      error?: { status?: string; errors?: Array<{ reason?: string }>; details?: Array<{ reason?: string }> };
    };
    return error?.errors?.[0]?.reason ?? error?.details?.find((detail) => detail.reason)?.reason ?? error?.status ?? "";
  } catch {
    return "";
  }
}

/** True for failures that Google's documentation says to wait out. */
function isPassing(status: number, reason: string): boolean {
  if (status === 403) return reason === "rateLimitExceeded" || reason === "userRateLimitExceeded";
  return status === 408 || status === 429 || status >= 500;
}

/** What a refusal means for the person looking at the screen. */
function explain(status: number, reason: string, what: string): ObscuraError {
  if (isPassing(status, reason)) {
    return new StorageUnavailableError("Google Drive is not answering properly at the moment. Try again in a few minutes.");
  }
  switch (reason) {
    case "storageQuotaExceeded":
      return new StorageFullError("Your Google Drive is full. Nothing more can be stored until you free up space.");
    case "dailyLimitExceeded":
      return new StorageUnavailableError("Google's daily limit for this app is used up. Try again tomorrow.");
    case "domainPolicy":
      return new StorageUnavailableError("The administrator of this Google account does not allow apps to use Google Drive.");
    case "appNotAuthorizedToFile":
    case "insufficientFilePermissions":
    case "insufficientPermissions":
    case "ACCESS_TOKEN_SCOPE_INSUFFICIENT":
      return new ObscuraError("Google Drive did not allow this. Sign in again and allow access to the files Obscura creates.");
  }
  if (status === 404) {
    // Not a "no such file": what is missing is something this was sure of, usually the vault's own folder.
    return new StorageUnavailableError("Google Drive no longer has the folder of this vault. Was it moved or deleted?");
  }
  return new ObscuraError(`Google Drive refused to ${what} (${status}${reason ? `, ${reason}` : ""}).`);
}

/** Milliseconds from a `Retry-After` header: seconds, or a date. */
function retryAfterMs(header: string | null): number | null {
  if (!header) return null;
  const seconds = Number(header);
  const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - Date.now();
  return Number.isFinite(ms) && ms >= 0 ? ms : null;
}

/** A resumable session that Google has given up on. What it had received is gone. */
class SessionLostError extends ObscuraError {
  constructor() {
    super("Google Drive dropped the upload before it was complete. Try again.");
  }
}

/** An earlier or the current version of a file, as Drive keeps them. */
interface Revision {
  id: string;
  isHead: boolean;
}

export class GoogleDriveBackend implements StorageBackend {
  readonly kind = "googleDrive";

  private readonly getAccessToken: (rejected?: string) => Promise<string>;
  private readonly fetchImpl: FetchLike;
  private readonly rootFolderName: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private rootFolderId: string | undefined;
  private rootChecked = false;
  private findingRoot: Promise<string | null> | null = null;
  private creatingRoot: Promise<string> | null = null;

  /** Folder path → ids of every folder with that path, the oldest first. */
  private readonly folders = new Map<string, string[]>();
  /** Object path → id, from the last time it was seen. Only good for reading; see {@link get}. */
  private readonly seen = new Map<string, string>();
  /** Serialises concurrent creation of the same folder, which would otherwise duplicate it. */
  private readonly inflightFolders = new Map<string, Promise<string[]>>();
  /** Ids reserved with Google and not used yet. */
  private readonly spareIds: string[] = [];

  constructor(options: GoogleDriveBackendOptions) {
    this.getAccessToken = options.getAccessToken;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.rootFolderId = options.rootFolderId;
    this.rootFolderName = options.rootFolderName ?? "Obscura";
    this.sleep = options.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  }

  // ── HTTP plumbing ──────────────────────────────────────────────────────────

  /**
   * One request to Drive, tried again for as long as the failure is one that passes.
   *
   * Reading the answer is part of the attempt: a connection that breaks in the middle of a download is as
   * passing as one that never came about. `what` completes the sentence "Google Drive refused to …".
   *
   * `accept` names refusals that mean something to the caller. They come back with `body` null.
   */
  private async request<T>(
    what: string,
    url: string,
    init: RequestInit,
    read: Read<T>,
    accept: number[] = [],
  ): Promise<{ status: number; headers: Headers; body: T | null }> {
    let token = await this.getAccessToken();
    let renewed = false;
    for (let attempt = 1; ; attempt++) {
      const headers = new Headers(init.headers);
      headers.set("authorization", `Bearer ${token}`);

      let response: Response;
      try {
        response = await this.fetchImpl(url, { ...init, headers });
        const { status } = response;
        if (response.ok) return { status, headers: response.headers, body: await read(response) };
        if (accept.includes(status)) return { status, headers: response.headers, body: null };
      } catch {
        // `fetch` and the body readers throw when the connection fails, and only then.
        if (attempt === MAX_ATTEMPTS) {
          throw new StorageUnavailableError("Google Drive could not be reached. Check the internet connection.");
        }
        await this.pause(attempt, null);
        continue;
      }

      if (response.status === 401) {
        // Once per request. A new token that is refused as well will not get better by asking again.
        const next = renewed ? token : await this.getAccessToken(token);
        if (next === token) throw new SignInRequiredError();
        token = next;
        renewed = true;
        attempt--;
        continue;
      }

      const reason = await reasonOf(response);
      const asked = retryAfterMs(response.headers.get("retry-after"));
      if (!isPassing(response.status, reason) || attempt === MAX_ATTEMPTS || (asked ?? 0) > MAX_RETRY_AFTER_MS) {
        throw explain(response.status, reason, what);
      }
      await this.pause(attempt, asked);
    }
  }

  /** Google's formula: 1, 2, 4 … seconds plus up to one more at random, so that clients do not march in step. */
  private pause(attempt: number, asked: number | null): Promise<void> {
    const backoff = Math.min(2 ** (attempt - 1) * 1000 + Math.random() * 1000, MAX_WAIT_MS);
    return this.sleep(Math.max(backoff, asked ?? 0));
  }

  private async json<T>(what: string, url: string, init: RequestInit = {}): Promise<T> {
    return (await this.request(what, url, init, readJson<T>)).body as T; // never null: nothing is accepted here
  }

  /** Every file that matches a query, all pages of it. An empty query is everything this app can see. */
  private async search(query: string): Promise<DriveFile[]> {
    const out: DriveFile[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({
        q: query ? `${query} and trashed=false` : "trashed=false",
        fields: `nextPageToken,files(${FILE_FIELDS})`,
        pageSize: "1000",
        spaces: "drive",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const page: { files: DriveFile[]; nextPageToken?: string } = await this.json(
        "list files",
        `${DRIVE_FILES}?${params}`,
      );
      out.push(...page.files);
      pageToken = page.nextPageToken;
    } while (pageToken);
    return out;
  }

  // ── creating things exactly once ───────────────────────────────────────────

  /** An id Google has set aside for us, which is what makes a create safe to repeat. */
  private async reserveId(): Promise<string> {
    for (;;) {
      const id = this.spareIds.pop();
      if (id) return id;
      const { ids } = await this.json<{ ids: string[] }>("reserve ids", `${DRIVE_FILES}/generateIds?count=100&space=drive`);
      this.spareIds.push(...ids);
    }
  }

  /** A new file with content, or a new folder without. */
  private async createFile(name: string, parents: string[], data: Uint8Array | null): Promise<DriveFile> {
    const id = await this.reserveId();
    const metadata = { id, name, parents, mimeType: data ? BLOB_MIME : FOLDER_MIME };
    const { body } = data
      ? await this.request(
          "store a file",
          `${DRIVE_UPLOAD}?uploadType=multipart&fields=${FILE_FIELDS}`,
          multipart(metadata, data),
          readJson<DriveFile>,
          [409],
        )
      : await this.request(
          "create a folder",
          `${DRIVE_FILES}?fields=${FILE_FIELDS}`,
          { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(metadata) },
          readJson<DriveFile>,
          [409],
        );
    // The id was ours alone, so 409, "exists already", means that an earlier attempt went through and only
    // its answer was lost.
    return body ?? this.json("look up a file", `${DRIVE_FILES}/${id}?fields=${FILE_FIELDS}`);
  }

  // ── folders ────────────────────────────────────────────────────────────────

  /**
   * The id of the vault's root folder, created if there is none. Worth remembering: with it the next session
   * goes straight to this folder instead of to whatever has the same name by then.
   */
  async ensureRoot(): Promise<string> {
    const found = await this.findRoot();
    if (found) return found;
    this.creatingRoot ??= this.createRoot().finally(() => {
      this.creatingRoot = null;
    });
    return this.keepRoot(await this.creatingRoot);
  }

  /** The root folder, or null when there is none yet. Looking into a Drive leaves nothing behind in it. */
  private async findRoot(): Promise<string | null> {
    if (this.rootFolderId && this.rootChecked) return this.rootFolderId;
    this.findingRoot ??= (this.rootFolderId ? this.checkRoot(this.rootFolderId) : this.searchRoot()).finally(() => {
      this.findingRoot = null;
    });
    const id = await this.findingRoot;
    return id && this.keepRoot(id);
  }

  private keepRoot(id: string): string {
    this.rootFolderId = id;
    this.rootChecked = true;
    return id;
  }

  private async checkRoot(id: string): Promise<string> {
    const { body } = await this.request(
      "open the vault's folder",
      `${DRIVE_FILES}/${id}?fields=id,trashed`,
      {},
      readJson<{ trashed?: boolean }>,
      [404],
    );
    if (!body || body.trashed) {
      throw new StorageUnavailableError(
        "The folder of this vault is not in this Google account. It may have been deleted, or belong to another account.",
      );
    }
    return id;
  }

  private async createRoot(): Promise<string> {
    const created = await this.createFile(this.rootFolderName, [], null);
    // Look again instead of taking the new one: another device may have done the same a moment earlier.
    return (await this.searchRoot(created)) as string;
  }

  /** The folder of this name that counts. `created` is one that a search may not know about yet. */
  private async searchRoot(created?: DriveFile): Promise<string | null> {
    const found = await this.search(`name=${quoted(this.rootFolderName)} and mimeType='${FOLDER_MIME}'`);
    if (created && !found.some((folder) => folder.id === created.id)) found.push(created);
    found.sort(byAge);
    const oldest = found[0];
    if (!oldest) return null;
    if (found.length === 1) return oldest.id;

    const withVault: string[] = [];
    for (const folder of found) {
      const manifests = await this.search(`${inAnyOf([folder.id])} and name=${quoted(MANIFEST_NAME)}`);
      if (manifests.length > 0) withVault.push(folder.id);
    }
    if (withVault.length > 1) {
      throw new ObscuraError(
        `There are ${withVault.length} folders called "${this.rootFolderName}" in this Google Drive and more than one ` +
          "holds a vault. Give one of them another name in Google Drive, then try again.",
      );
    }
    return withVault[0] ?? oldest.id;
  }

  /** Ids of the folders at a path, the oldest first. Null when there is none and `create` is not set. */
  private async folderIds(segments: string[], create: boolean): Promise<string[] | null> {
    const root = create ? await this.ensureRoot() : await this.findRoot();
    if (!root) return null;
    let ids = [root];
    let path = "";
    for (const segment of segments) {
      path = path ? `${path}/${segment}` : segment;
      const known = this.folders.get(path);
      if (known) {
        ids = known;
        continue;
      }
      const below = create ? await this.ensureFolder(ids, segment, path) : await this.findFolders(ids, segment);
      if (below.length === 0) return null;
      this.folders.set(path, below);
      ids = below;
    }
    return ids;
  }

  private async findFolders(parents: string[], name: string): Promise<string[]> {
    const query = `${inAnyOf(parents)} and name=${quoted(name)} and mimeType='${FOLDER_MIME}'`;
    return (await this.search(query)).sort(byAge).map((folder) => folder.id);
  }

  private async ensureFolder(parents: string[], name: string, path: string): Promise<string[]> {
    let task = this.inflightFolders.get(path);
    if (!task) {
      task = (async () => {
        const existing = await this.findFolders(parents, name);
        if (existing.length > 0) return existing;
        const created = await this.createFile(name, [parents[0] as string], null);
        // Again, whoever else was creating it at this moment has to end up in the same place.
        const all = await this.findFolders(parents, name);
        return all.includes(created.id) ? all : [...all, created.id];
      })().finally(() => this.inflightFolders.delete(path));
      this.inflightFolders.set(path, task);
    }
    return task;
  }

  private static split(path: string): { parent: string[]; name: string } {
    const parent = path.split("/").filter(Boolean);
    const name = parent.pop();
    if (!name) throw new ObscuraError("an object needs a name");
    return { parent, name };
  }

  /** Every object with this path, the oldest first. More than one is an accident, and the first one counts. */
  private async findAll(path: string): Promise<DriveFile[]> {
    const { parent, name } = GoogleDriveBackend.split(path);
    const parents = await this.folderIds(parent, false);
    if (!parents) return [];
    const files = await this.search(`${inAnyOf(parents)} and name=${quoted(name)}`);
    return files.filter((file) => file.mimeType !== FOLDER_MIME).sort(byAge);
  }

  private async find(path: string): Promise<DriveFile | null> {
    const file = (await this.findAll(path))[0] ?? null;
    if (file) this.seen.set(path, file.id);
    else this.seen.delete(path);
    return file;
  }

  // ── StorageBackend ─────────────────────────────────────────────────────────

  async put(path: string, data: Uint8Array): Promise<void> {
    try {
      await this.putStream(path, data.length, [data]);
    } catch (error) {
      // Everything is still here, so a session that Google gave up on is simply started over.
      if (!(error instanceof SessionLostError)) throw error;
      await this.putStream(path, data.length, [data]);
    }
  }

  async putStream(path: string, size: number, source: ByteStream): Promise<void> {
    const existing = await this.find(path);
    if (!existing) await this.store(path, size, source);
    else if (size > RESUMABLE_THRESHOLD) this.checkSize(await this.upload(existing.id, {}, size, source), size);
    else await this.updateContent(existing.id, await collect(size, source));
  }

  /**
   * Store an object that nobody else has stored under this path.
   *
   * Drive cannot check and create in one step, and would happily keep both. So the file is created first and
   * then everything of that name is looked at: if another device has an older one, ours goes again. Both
   * devices come to the same conclusion, because "the oldest" is the same file for everyone.
   */
  async create(path: string, size: number, source: ByteStream): Promise<boolean> {
    const created = await this.store(path, size, source);
    const others = (await this.findAll(path)).filter((file) => file.id !== created.id);
    if (others.every((file) => byAge(created, file) < 0)) return true;
    await this.request("remove a file", `${DRIVE_FILES}/${created.id}`, { method: "DELETE" }, readNothing, [404]);
    return false;
  }

  /** Create a new file at a path, through a resumable session when it is large. */
  private async store(path: string, size: number, source: ByteStream): Promise<DriveFile> {
    const { parent, name } = GoogleDriveBackend.split(path);
    const folder = ((await this.folderIds(parent, true)) as string[])[0] as string;
    const stored =
      size > RESUMABLE_THRESHOLD
        ? await this.upload(null, { id: await this.reserveId(), name, parents: [folder], mimeType: BLOB_MIME }, size, source)
        : await this.createFile(name, [folder], await collect(size, source));
    this.checkSize(stored, size);
    return stored;
  }

  private checkSize(stored: DriveFile, expected: number): void {
    if (stored.size !== undefined && Number(stored.size) !== expected) {
      throw new ObscuraError(`Google Drive kept ${stored.size} of ${expected} bytes. Try again.`);
    }
  }

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    // An id from a listing saves the lookup, which would double the requests of an export. If the object is
    // gone by now the id answers "not found", and then the path is looked up properly.
    const known = this.seen.get(path);
    if (known) {
      const data = await this.download(known, range);
      if (data) return data;
    }
    const file = await this.find(path);
    const data = file ? await this.download(file.id, range) : null;
    if (!data) throw new NotFoundError(`no such object: ${path}`);
    return data;
  }

  /** The bytes of a file, or null when it does not exist. A range past the end gives no bytes. */
  private async download(fileId: string, range?: { start: number; end: number }): Promise<Uint8Array | null> {
    const { status, body } = await this.request(
      "read a file",
      `${DRIVE_FILES}/${fileId}?alt=media`,
      range ? { headers: { range: `bytes=${range.start}-${range.end}` } } : {},
      readBytes,
      [404, 416],
    );
    return status === 416 ? new Uint8Array(0) : body;
  }

  async list(prefix: string): Promise<string[]> {
    return (await this.listObjects(prefix)).map((object) => object.path);
  }

  async listObjects(prefix: string): Promise<StoredObject[]> {
    const segments = prefix.split("/").filter(Boolean);
    const found = segments.length < DIRECTORY_DEPTH ? await this.listEverything(segments) : await this.listFolder(segments);

    // The oldest of several objects with one path is the object. The others are shown under a name of their
    // own, the way a sync tool names a conflict copy, so that somebody hears about them.
    found.sort((a, b) => (a.path !== b.path ? (a.path < b.path ? -1 : 1) : byAge(a.file, b.file)));
    const out: StoredObject[] = [];
    let copies = 0;
    for (const [i, { path, file }] of found.entries()) {
      copies = i > 0 && found[i - 1]?.path === path ? copies + 1 : 0;
      if (copies === 0) this.seen.set(path, file.id);
      const object: StoredObject = { path: copies === 0 ? path : path.replace(/(\.[^./]*)?$/, ` (${copies + 1})$1`) };
      if (file.size !== undefined) object.size = Number(file.size);
      if (file.modifiedTime !== undefined) object.modifiedAt = Date.parse(file.modifiedTime);
      out.push(object);
    }
    return out;
  }

  /** What is in one folder, and in the folders inside it should there be any. */
  private async listFolder(segments: string[]): Promise<Array<{ path: string; file: DriveFile }>> {
    const parents = await this.folderIds(segments, false);
    if (!parents) return [];
    const out: Array<{ path: string; file: DriveFile }> = [];
    const below = new Set<string>();
    for (const file of await this.search(inAnyOf(parents))) {
      if (file.mimeType === FOLDER_MIME) below.add(file.name);
      else out.push({ path: [...segments, file.name].join("/"), file });
    }
    for (const name of below) out.push(...(await this.listFolder([...segments, name])));
    return out;
  }

  /**
   * What is in a whole tree, from one listing of everything this app can see.
   *
   * Every folder of a vault is two levels deep, so walking them takes a request or two for each. All files at
   * once are a page per thousand, and the paths follow from the parents.
   */
  private async listEverything(segments: string[]): Promise<Array<{ path: string; file: DriveFile }>> {
    const top = await this.folderIds(segments, false);
    if (!top) return [];
    const files = await this.search("");
    const byId = new Map(files.map((file) => [file.id, file]));
    const prefix = segments.join("/");
    const known = new Map<string, string | null>(top.map((id) => [id, prefix]));
    const pathOf = (id: string | undefined, depth = 0): string | null => {
      if (id === undefined || depth > 100) return null;
      const cached = known.get(id);
      if (cached !== undefined) return cached;
      const folder = byId.get(id);
      const above = folder ? pathOf(folder.parents?.[0], depth + 1) : null;
      const path = above === null ? null : above ? `${above}/${folder?.name}` : (folder?.name ?? null);
      known.set(id, path);
      return path;
    };
    const out: Array<{ path: string; file: DriveFile }> = [];
    for (const file of files) {
      if (file.mimeType === FOLDER_MIME) continue;
      const above = pathOf(file.parents?.[0]);
      if (above !== null) out.push({ path: above ? `${above}/${file.name}` : file.name, file });
    }
    return out;
  }

  async delete(path: string): Promise<void> {
    const file = await this.find(path);
    if (!file) return;
    await this.request("delete a file", `${DRIVE_FILES}/${file.id}`, { method: "DELETE" }, readNothing, [404]);
    this.seen.delete(path);
  }

  async stat(path: string): Promise<{ size: number } | null> {
    const file = await this.find(path);
    return file ? { size: Number(file.size ?? 0) } : null;
  }

  /**
   * Relocate by metadata: rename and reparent in one `files.update`, moving no bytes.
   *
   * This is what makes trashing a 4 GB video cost one request instead of 8 GB of transfer. It also
   * preserves the fileId, so anything holding a link to the object keeps working.
   */
  async move(from: string, to: string): Promise<void> {
    const file = await this.find(from);
    if (!file) throw new NotFoundError(`no such object: ${from}`);

    const target = GoogleDriveBackend.split(to);
    const targetParent = ((await this.folderIds(target.parent, true)) as string[])[0] as string;
    const parents = file.parents ?? [];

    // Drive treats parents as a set, so a move is "add the new one, remove the old one" rather than an
    // assignment. A file has exactly one parent, and leaving out `removeParents` is refused.
    const query = new URLSearchParams({ fields: "id" });
    if (!parents.includes(targetParent)) {
      query.set("addParents", targetParent);
      if (parents.length > 0) query.set("removeParents", parents.join(","));
    }
    await this.json("move a file", `${DRIVE_FILES}/${file.id}?${query}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: target.name }),
    });

    this.seen.delete(from);
    this.seen.set(to, file.id);
  }

  // ── resumable uploads ──────────────────────────────────────────────────────

  /**
   * Upload in parts, and carry on after an interruption from where Google says it got to.
   *
   * `fileId` non-null updates an existing file in place. The last part is held back until the source has
   * finished, because sending it is what makes the file appear.
   */
  private async upload(fileId: string | null, metadata: object, size: number, source: ByteStream): Promise<DriveFile> {
    const { headers } = await this.request(
      "start an upload",
      `${DRIVE_UPLOAD}${fileId ? `/${fileId}` : ""}?uploadType=resumable&fields=${FILE_FIELDS}`,
      {
        method: fileId ? "PATCH" : "POST",
        headers: {
          "content-type": "application/json; charset=UTF-8",
          "x-upload-content-type": BLOB_MIME,
          "x-upload-content-length": String(size),
        },
        body: JSON.stringify(metadata),
      },
      readNothing,
    );
    const session = headers.get("location");
    if (!session) throw new ObscuraError("Google Drive did not say where to upload to.");

    const part = new Uint8Array(Math.min(PART_BYTES, size));
    let filled = 0;
    let sent = 0; // bytes that came before `part`, all of them confirmed
    for await (const piece of source) {
      for (let at = 0; at < piece.length; ) {
        if (filled === part.length) {
          await this.sendPart(session, part, sent, size);
          sent += filled;
          filled = 0;
        }
        const take = Math.min(piece.length - at, part.length - filled);
        part.set(piece.subarray(at, at + take), filled);
        filled += take;
        at += take;
      }
      if (sent + filled > size) break;
    }
    if (sent + filled !== size) {
      throw new ObscuraError(`${sent + filled} bytes instead of the ${size} that were announced`);
    }
    const stored = await this.sendPart(session, part.subarray(0, filled), sent, size);
    if (!stored) throw new SessionLostError();
    return stored;
  }

  /**
   * Send one part until Google has all of it. Answers with the file once the upload is complete.
   *
   * After a failure the session is asked how far it got before anything is sent again, as the documentation
   * prescribes: the bytes may have arrived although the answer did not.
   */
  private async sendPart(session: string, part: Uint8Array, start: number, size: number): Promise<DriveFile | null> {
    let done = 0;
    let stalls = 0;
    for (let failures = 0; ; ) {
      const from = start + done;
      const body = part.subarray(done);
      let answer: { stored: number | null; file: DriveFile | null } | null;
      answer = await this.putToSession(session, body, `bytes ${from}-${from + body.length - 1}/${size}`);
      if (!answer) {
        if (++failures === MAX_ATTEMPTS) {
          throw new StorageUnavailableError("Google Drive could not be reached. Check the internet connection.");
        }
        await this.pause(failures, null);
        answer = await this.putToSession(session, new Uint8Array(0), `bytes */${size}`);
        if (!answer) continue;
      }
      if (answer.file) return answer.file;

      const before = done;
      done = Math.min(part.length, Math.max(done, (answer.stored ?? 0) - start));
      // No word on how much has arrived means "nothing". A second time in a row it rather means that this
      // browser does not get to see the header. Assume all of it then: if that is wrong, the next part leaves
      // a gap and is refused, and the size is compared at the end.
      if (answer.stored === null && stalls > 0) done = part.length;
      if (done === part.length) return null;
      if (done > before) stalls = 0;
      else if (++stalls === MAX_ATTEMPTS) throw new SessionLostError();
    }
  }

  /** One request to an upload session. Null when it is worth asking again. */
  private async putToSession(
    session: string,
    body: Uint8Array,
    contentRange: string,
  ): Promise<{ stored: number | null; file: DriveFile | null } | null> {
    let response: Response;
    try {
      // No token: the session's address is the permission, and it outlives the hour a token lasts.
      response = await this.fetchImpl(session, {
        method: "PUT",
        headers: { "content-range": contentRange },
        body: asBody(body),
      });
      if (response.ok) return { stored: null, file: await readJson<DriveFile>(response) };
    } catch {
      return null;
    }
    if (response.status === 308) {
      const received = /(\d+)$/.exec(response.headers.get("range") ?? "")?.[1];
      return { stored: received === undefined ? null : Number(received) + 1, file: null };
    }
    const reason = await reasonOf(response);
    if (isPassing(response.status, reason)) return null;
    if (reason === "storageQuotaExceeded") throw explain(response.status, reason, "store a file");
    throw new SessionLostError();
  }

  // ── history ────────────────────────────────────────────────────────────────

  /**
   * Delete the earlier versions of an object that Drive keeps by itself. Answers how many are left.
   *
   * Matters for the vault file: after a password change the version before it is still there for a month, and
   * the old password opens it.
   */
  async dropHistory(path: string): Promise<number> {
    const file = await this.find(path);
    if (!file) return 0;
    for (const revision of await this.listRevisions(file.id)) {
      if (revision.isHead) continue;
      try {
        await this.deleteRevision(file.id, revision.id);
      } catch (error) {
        if (error instanceof SignInRequiredError || error instanceof StorageUnavailableError) throw error;
        // Counted below. The caller has to say that something is left, not that nothing was done.
      }
    }
    return (await this.listRevisions(file.id)).filter((revision) => !revision.isHead).length;
  }

  /** `files.update` with media: replaces bytes, preserves fileId, links, and permissions. */
  private async updateContent(fileId: string, data: Uint8Array): Promise<void> {
    if (data.length > RESUMABLE_THRESHOLD) {
      this.checkSize(await this.upload(fileId, {}, data.length, [data]), data.length);
      return;
    }
    const stored = await this.json<DriveFile>(
      "store a file",
      `${DRIVE_UPLOAD}/${fileId}?uploadType=media&fields=id,name,size`,
      { method: "PATCH", headers: { "content-type": BLOB_MIME }, body: asBody(data) },
    );
    this.checkSize(stored, data.length);
  }

  private async listRevisions(fileId: string): Promise<Revision[]> {
    const ids: string[] = [];
    let pageToken: string | undefined;
    do {
      const params = new URLSearchParams({ fields: "nextPageToken,revisions(id)", pageSize: "1000" });
      if (pageToken) params.set("pageToken", pageToken);
      const page: { revisions?: Array<{ id: string }>; nextPageToken?: string } = await this.json(
        "list versions",
        `${DRIVE_FILES}/${fileId}/revisions?${params}`,
      );
      ids.push(...(page.revisions ?? []).map((revision) => revision.id));
      pageToken = page.nextPageToken;
    } while (pageToken);
    // Asked for rather than guessed from the position in the list, whose order is not documented. Without an
    // answer every version counts as the current one: deleting the wrong one cannot be undone.
    const { headRevisionId } = await this.json<{ headRevisionId?: string }>(
      "look up a file",
      `${DRIVE_FILES}/${fileId}?fields=headRevisionId`,
    );
    return ids.map((id) => ({ id, isHead: headRevisionId === undefined || id === headRevisionId }));
  }

  /**
   * Delete a revision.
   *
   * Drive refuses for the current version. A refusal is an error and not a silent no-op, because a caller that
   * believes it removed something it did not is the worst possible failure here.
   *
   * One page of Google's documentation says that a revision has to be marked "Keep Forever" before it can be
   * deleted, another says nothing of the kind. So it is tried plainly first and with the mark second.
   */
  private async deleteRevision(fileId: string, revisionId: string): Promise<void> {
    const url = `${DRIVE_FILES}/${fileId}/revisions/${revisionId}`;
    const remove = (accept: number[]) =>
      this.request("delete an earlier version", url, { method: "DELETE" }, readNothing, accept);
    const { status } = await remove([400, 403, 404]);
    if (status !== 400 && status !== 403) return;
    await this.json("mark an earlier version", url, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ keepForever: true }),
    });
    await remove([404]);
  }
}

/** Metadata and content in one request, for files too small to be worth a session. */
function multipart(metadata: object, data: Uint8Array): RequestInit {
  const boundary = `obscura${crypto.randomUUID()}`;
  const encoder = new TextEncoder();
  const head = encoder.encode(
    `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n` +
      `${JSON.stringify(metadata)}\r\n--${boundary}\r\nContent-Type: ${BLOB_MIME}\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--`);
  const body = new Uint8Array(head.length + data.length + tail.length);
  body.set(head, 0);
  body.set(data, head.length);
  body.set(tail, head.length + data.length);
  return {
    method: "POST",
    headers: { "content-type": `multipart/related; boundary=${boundary}` },
    body: asBody(body),
  };
}
