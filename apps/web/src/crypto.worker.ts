/// <reference lib="webworker" />
/**
 * Crypto worker — the only place in the web console that ever holds key material.
 *
 * Everything vault-related runs here, off the main thread, for two reasons:
 *
 *  1. Argon2id at 64 MiB and encrypting a multi-gigabyte Takeout archive would freeze the tab.
 *  2. Key material stays out of the DOM context, where an injected script or a browser extension is
 *     most likely to be looking. Not a hard boundary — a compromised page can still post messages
 *     here — but it removes the trivial path.
 *
 * The master key never crosses back to the main thread. The UI asks for operations and receives
 * results; it never receives the key.
 *
 * Two rules keep vaults apart and whole:
 *
 *  - **A request belongs to one opening of one vault.** Everything below works on the {@link Open} it was
 *    called with, never on "the current vault".
 *  - **Whatever changes a vault holds its lock**, which all tabs of this browser share. Storing single files
 *    can go on side by side. What rearranges the vault, such as a new password or a deleted folder, waits
 *    until it is alone.
 */

import {
  GoogleDriveBackend,
  INTERNAL_DIR,
  MemoryBackend,
  NameTakenError,
  ObscuraError,
  PHRASE_WORD_COUNT,
  SignInRequiredError,
  StorageUnavailableError,
  UnlockError,
  Vault,
  blobSource,
  blobStream,
  createKeyBackup,
  describeDelay,
  emptyTrash,
  exportVault,
  fsck,
  importArchive,
  listTrash,
  loadState,
  manifestFromWraps,
  moveToTrash,
  newThrottleState,
  openKeyBackup,
  parseKeyBackup,
  phraseFingerprint,
  phraseToSecret,
  phraseWords,
  purgeFromTrash,
  recordFailure,
  recordSuccess,
  repair,
  restoreFromTrash,
  secretToPhrase,
  stopsTheBatch,
  summariseWraps,
  throttleDelayRemaining,
  toRecoveryCode,
  trashFolder,
  unlockWithPasskey,
  unlockWithRecovery,
  verifyPassword,
  type DirEntry,
  type ExportableVault,
  type StorageBackend,
  type VaultManifest,
} from "@obscura/crypto-core";

import { HandleBackend } from "./handleBackend.ts";
import { folderOf, join, nameOf } from "./paths.ts";
import type { CallName, Failure, Found, Home, NewPhrase, Params, Place, Progress, Reply, Request, Result, Unlocked, WorkSummary } from "./protocol.ts";
import { ThumbnailMaker } from "./thumbnails.ts";
import { VaultIndex, type Folders } from "./vaultIndex.ts";
import { countFiles, documents, latestPhotos, photosByMonth, search } from "./vaultViews.ts";

/** A refusal of this worker, as opposed to one of the vault. */
class Refusal extends ObscuraError {
  override readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One opening of one place. */
interface Open {
  session: number;
  home: Home["kind"];
  backend: StorageBackend;
  vault: Vault | null;
  /** Everything that is under way, by the id of its call. */
  jobs: Map<number, Job>;
  /** What is made from the decrypted vault, and goes with the key. */
  index: VaultIndex | null;
  thumbnails: ThumbnailMaker | null;
}

interface Job {
  id: number;
  /** Runs for long, and has something to lose when it is cut off. */
  long: boolean;
  /** Aborted when somebody pressed Stop, or the vault was locked. */
  signal: AbortSignal;
  stop: () => void;
  report: (progress: Progress) => void;
}

const hasLongJob = (at: Open): boolean => [...at.jobs.values()].some((job) => job.long);

let place: Open | null = null;
let sessions = 0;

function need(at: Open): Vault {
  if (!at.vault) throw new Refusal("locked", "The vault is locked.");
  return at.vault;
}

// ── locks ─────────────────────────────────────────────────────────────────────

/** Longest wait for another tab, or for a job in this one. Beyond this it is better to say so. */
const LOCK_WAIT_MS = 15_000;

/**
 * Change the vault while holding its lock.
 *
 * "shared" is for what other clients can do at the same time anyway, and what is safe because every new
 * object is created only where there is none. "exclusive" is for what would pull the rug from under those.
 *
 * `paths` are those at which something is different afterwards, for the index to look there again.
 */
async function change<T>(at: Open, mode: LockMode, task: (vault: Vault) => Promise<T>, ...paths: string[]): Promise<T> {
  const vault = need(at);
  let granted = false;
  try {
    return (await navigator.locks.request(
      `obscura:vault:${vault.vaultId}`,
      { mode, signal: AbortSignal.timeout(LOCK_WAIT_MS) },
      async () => {
        granted = true;
        try {
          return await task(vault);
        } finally {
          for (const path of paths) at.index?.touch(path); // also when it failed: some of it may be done
        }
      },
    )) as T;
  } catch (error) {
    if (granted || !(error instanceof DOMException)) throw error;
    throw new Refusal("busy", "Something is still being stored in this vault, here or in another tab. Try again when that is done.");
  }
}

// ── opening ───────────────────────────────────────────────────────────────────

async function backendFor(home: Home): Promise<StorageBackend> {
  switch (home.kind) {
    case "memory":
      return new MemoryBackend();
    case "folder":
      return new HandleBackend("folder", home.handle);
    case "browser": {
      const vaults = await (await navigator.storage.getDirectory()).getDirectoryHandle("vaults", { create: true });
      try {
        return new HandleBackend("browser", await vaults.getDirectoryHandle(home.directory, { create: home.create }));
      } catch (error) {
        if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
        throw new StorageUnavailableError(
          "This browser no longer has this vault. Its storage was cleared, by you or by the browser.",
        );
      }
    }
    case "drive": {
      let { token } = home;
      let asking: Promise<string> | null = null;
      return new GoogleDriveBackend({
        rootFolderName: home.folderName,
        rootFolderId: home.folderId,
        // Several requests can hear at the same time that the hour is over. One question is enough for them.
        getAccessToken: async (rejected) => {
          if (token !== rejected) return token;
          asking ??= askForToken()
            .then((next) => (token = next))
            .finally(() => (asking = null));
          return asking;
        },
      });
    }
  }
}

/** Questions to the page that have no answer yet. */
const questions = new Map<number, (token: string | null) => void>();
let lastQuestion = 0;

/** Have somebody sign in to Google again. Takes as long as it takes them. */
function askForToken(): Promise<string> {
  const ask = ++lastQuestion;
  return new Promise((resolve, reject) => {
    questions.set(ask, (token) => (token ? resolve(token) : reject(new SignInRequiredError("The sign-in with Google has expired."))));
    post({ ask });
  });
}

async function look(at: Open): Promise<Place> {
  const found = await Vault.inspect(at.backend);
  const manifest = found.state === "vault" ? found.manifest : null;
  return {
    session: at.session,
    home: at.home,
    state: found.state,
    vaultId: manifest?.vaultId ?? null,
    passkeys: manifest ? summariseWraps(manifest).flatMap((key) => key.credentialId ?? []) : [],
  };
}

/** Keep an unlocked vault, unless the page has moved on to another place while the key was being derived. */
async function keep(at: Open, vault: Vault): Promise<Unlocked> {
  if (place !== at) {
    vault.lock();
    throw otherVault();
  }
  at.vault?.lock();
  at.vault = vault;
  at.index = new VaultIndex(vault, () => at.vault === vault && post({ news: at.session }));
  // Two at a time, and one while there is more important work: storing files needs the same processor and storage.
  at.thumbnails = new ThumbnailMaker(vault, () => (hasLongJob(at) ? 1 : 2));
  if (at.backend instanceof HandleBackend && at.home === "browser") void sweep(at.backend, vault.vaultId);
  const folderId = at.backend instanceof GoogleDriveBackend ? await at.backend.ensureRoot() : undefined;
  return { vaultId: vault.vaultId, ownsFiles: await vault.ownsStoredFiles(), folderId };
}

/** Clear up after tabs that were closed in the middle of a write, if nobody is writing at the moment. */
async function sweep(backend: HandleBackend, vaultId: string): Promise<void> {
  await navigator.locks
    .request(`obscura:vault:${vaultId}`, { ifAvailable: true }, async (lock) => {
      if (lock) await backend.sweep();
    })
    .catch(() => {
      // Only a clean-up. It gets its next chance at the next unlock.
    });
}

/** Put a manifest in place, while no tab is changing the vault that it belongs to. */
async function putBack(at: Open, manifest: VaultManifest, replace: boolean): Promise<void> {
  await navigator.locks.request(`obscura:vault:${manifest.vaultId}`, () =>
    Vault.restoreManifest(at.backend, manifest, { replaceExisting: replace }),
  );
}

async function lock(at: Open): Promise<void> {
  for (const job of at.jobs.values()) job.stop();
  at.vault?.lock();
  at.vault = null;
  at.index = null;
  const { thumbnails } = at;
  at.thumbnails = null;
  await thumbnails?.close();
}

const OTHER_PHRASE = "That is a valid phrase, but not the one of this vault.";

const otherVault = () => new Refusal("other-vault", "That vault is no longer open in this tab.");

// ── wrong passwords ───────────────────────────────────────────────────────────

/**
 * Backoff for repeated failed unlocks in *this tab*.
 *
 * Defends the borrowed-laptop case, not a stolen vault: an attacker with a copy of the manifest is
 * not calling this code at all. See throttle.ts, and note that the real defence for a stolen file is
 * the cost of a guess, which is why key backups are sealed at 512 MiB.
 */
const throttle = newThrottleState();

/**
 * Try to open the vault with something a person typed.
 *
 * Only {@link UnlockError} means that it was wrong. A folder that is unplugged or a sign-in that has expired
 * is reported as what it is, and does not count against anybody.
 */
async function attempt<T>(wrong: string, open: () => Promise<T>): Promise<T> {
  const wait = throttleDelayRemaining(throttle);
  if (wait > 0) throw new Refusal("throttled", `Too many attempts. Wait ${describeDelay(wait)} and try again.`);
  try {
    const opened = await open();
    recordSuccess(throttle);
    return opened;
  } catch (error) {
    if (!(error instanceof UnlockError)) throw error;
    const next = recordFailure(throttle);
    throw new Refusal("unlock", next > 0 ? `${wrong} Wait ${describeDelay(next)} before the next try.` : wrong);
  }
}

// ── long jobs ─────────────────────────────────────────────────────────────────

class StoppedError extends ObscuraError {
  constructor() {
    super("Stopped.");
  }
}

function describe(error: unknown): { code: string; message: string } {
  if (error instanceof ObscuraError) return { code: error.code, message: error.message };
  if (error instanceof DOMException && (error.name === "NotReadableError" || error.name === "NotFoundError")) {
    return { code: "source", message: "The file could not be read. It may have been moved or changed." };
  }
  if (error instanceof RangeError) return { code: "memory", message: "The browser does not have enough memory for this." };
  // Never the raw error: a stack frame can carry key material.
  return { code: "error", message: error instanceof Error ? error.message : "That did not work." };
}

/** Put decrypted output together outside of this tab's memory: the browser moves large blobs to disk. */
function blobSink(): { sink: (chunk: Uint8Array) => void; finish: (type: string) => Promise<Blob> } {
  let done: Blob[] = [];
  let pending: Uint8Array<ArrayBuffer>[] = [];
  let size = 0;
  const flush = () => {
    done.push(new Blob(pending));
    pending = [];
    size = 0;
  };
  return {
    sink: (chunk) => {
      pending.push(chunk.slice());
      size += chunk.length;
      if (size >= 32 * 1024 * 1024) flush();
    },
    finish: async (type) => {
      flush();
      const blob = new Blob(done, { type });
      done = [];
      // A browser that ran out of room for it says so only when somebody reads.
      await blob.slice(-1).arrayBuffer();
      return blob;
    },
  };
}

function newPhrase(secret: Uint8Array): NewPhrase {
  return { phrase: secretToPhrase(secret), code: toRecoveryCode(secret), fingerprint: phraseFingerprint(secret) };
}

/** More than anybody reads through. The rest is a reason to type another letter. */
const MAX_HITS = 200;

async function read(at: Open): Promise<Folders> {
  need(at);
  return (at.index as VaultIndex).read();
}

/**
 * Some files and folders of a vault, in the shape that an export wants.
 *
 * Named from the folder that they have in common, so that what was picked in one folder does not come with the way to it,
 * and two of the same name from different folders stay apart.
 */
function only(vault: Vault, items: Array<Pick<Found, "path" | "kind" | "size">>): ExportableVault {
  const inside = (path: string) => items.some((other) => other.kind === "directory" && path.startsWith(`${other.path}/`));
  const picked = items.filter(({ path }) => !inside(path));
  let base = folderOf(picked[0]?.path ?? "");
  while (base && !picked.every(({ path }) => path.startsWith(`${base}/`))) base = folderOf(base);

  /** What is in the folders above those that were picked: only the way down to them. */
  const above = new Map<string, Map<string, { name: string; kind: DirEntry["kind"]; size?: number }>>();
  for (const { path, kind, size } of picked) {
    let folder = "";
    const names = (base ? path.slice(base.length + 1) : path).split("/");
    for (const [i, name] of names.entries()) {
      const last = i === names.length - 1;
      const entries = above.get(folder) ?? new Map();
      above.set(folder, entries.set(name, last ? { name, kind, size } : { name, kind: "directory" }));
      folder = join(folder, name);
    }
  }
  return {
    listDetailed: async (path = "") => {
      const entries = above.get(path);
      return entries ? { entries: [...entries.values()], unreadable: [] } : vault.listDetailed(join(base, path));
    },
    readFile: (path) => vault.readFile(join(base, path)),
    readStream: (path, sink) => vault.readStream(join(base, path), sink),
  };
}

/** One after the other, as one job. What does not work for one is told, and the others go on. */
async function each<T extends { path: string }>(items: T[], job: Job, task: (item: T) => Promise<unknown>): Promise<WorkSummary> {
  const done: string[] = [];
  const failures: Failure[] = [];
  for (const item of items) {
    if (job.signal.aborted) return { done, failures, stopped: "Stopped." };
    job.report({ done: done.length + failures.length, total: items.length, item: item.path });
    try {
      await task(item);
      done.push(item.path);
    } catch (error) {
      const reason = describe(error).message;
      failures.push({ path: item.path, reason });
      if (stopsTheBatch(error)) return { done, failures, stopped: reason };
    }
  }
  return { done, failures, stopped: null };
}

async function move({ from, to, kind }: Params<"move">, at: Open): Promise<null> {
  if (kind === "directory") await change(at, "exclusive", (vault) => vault.moveFolder(from, to), from, to);
  else await change(at, "shared", (vault) => vault.moveFile(from, to), from, to);
  return null;
}

/**
 * Trash, not destroy. The ids come back so the UI can offer an immediate undo, which is the only affordance that makes
 * deleting in an unrecoverable vault feel safe.
 */
async function remove({ path, kind }: Params<"remove">, at: Open): Promise<Result<"remove">> {
  if (kind === "file") return { ids: [(await change(at, "shared", (vault) => moveToTrash(vault, path), path)).id], keptFolders: [] };
  const { entries, keptFolders } = await change(at, "exclusive", (vault) => trashFolder(vault, path), path);
  return { ids: entries.map((entry) => entry.id), keptFolders };
}

/** All of it as one .zip, and what could not be read. */
async function archive(vault: ExportableVault, job: Job): Promise<Result<"export">> {
  const { sink, finish } = blobSink();
  const summary = await exportVault(vault, sink, {
    signal: job.signal,
    onProgress: ({ path, filesDone, bytesDone }) => job.report({ done: filesDone, total: 0, bytes: bytesDone, item: path }),
  });
  if (job.signal.aborted) throw new StoppedError();
  return { summary, blob: await finish("application/zip") };
}

type Handlers = { [K in CallName]: (params: Params<K>, at: Open, job: Job) => Promise<Result<K>> };

/** Calls that make sense without an open place. */
const PLACELESS: ReadonlySet<CallName> = new Set(["open", "shut", "answer", "phraseCheck", "readBackup"]);
/** Calls that run for long and can be stopped. No other vault can be opened meanwhile, unless this one is locked. */
const JOBS: ReadonlySet<CallName> = new Set(["upload", "moveAll", "removeAll", "download", "bundle", "check", "export", "importTakeout"]);

const handlers: Handlers = {
  async open({ home }) {
    // Not for a vault that was locked. Its last job may take a moment to notice, on a slow connection a long one, but
    // it has its own place and a key that is gone, so it cannot do anything to the next vault.
    if (place?.vault && hasLongJob(place)) {
      throw new Refusal("busy", "Something is still running in the open vault. Stop it or wait until it is done.");
    }
    const session = ++sessions; // before anything is waited for: the order of the calls counts
    const before = place;
    place = null;
    if (before) await lock(before);
    const next: Open = { session, home: home.kind, backend: await backendFor(home), vault: null, jobs: new Map(), index: null, thumbnails: null };
    const found = await look(next);
    // Two in a row: the later one counts, whichever is ready first.
    if (next.session !== sessions) throw otherVault();
    place = next;
    return found;
  },

  look: (_, at) => look(at),

  async shut() {
    if (place) await lock(place);
    return null;
  },

  async create({ password }, at) {
    const created = await Vault.create(at.backend, password);
    // The recovery secret crosses to the UI exactly once, to be shown. It is not retained here and
    // cannot be re-derived — docs/AUTH.md §1.2.
    return { ...(await keep(at, created.vault)), ...newPhrase(created.recoveryCode) };
  },

  async unlock({ password }, at) {
    return keep(at, await attempt("That is not the password of this vault.", () => Vault.unlockWithPassword(at.backend, password)));
  },

  async unlockWithPhrase({ phrase }, at) {
    // The phrase decodes to the same recovery secret the wrap was sealed under, so this is the
    // ordinary recovery path — no separate key type, no second format.
    const secret = phraseToSecret(phrase);
    try {
      return await keep(at, await attempt(OTHER_PHRASE, () => Vault.unlockWithRecovery(at.backend, secret)));
    } finally {
      secret.fill(0);
    }
  },

  async unlockWithPasskey({ credentialId, prfOutput }, at) {
    const prf = new Uint8Array(prfOutput);
    try {
      return await keep(
        at,
        await attempt("This passkey does not open this vault.", async () => {
          const manifest = await Vault.readManifest(at.backend);
          const wrap = manifest.keyWraps.find((w) => w.kdf.alg === "hkdf-sha256" && w.kdf.credentialId === credentialId);
          if (!wrap) throw new UnlockError();
          return Vault.attach(manifest, unlockWithPasskey(wrap, manifest.vaultId, prf), at.backend);
        }),
      );
    } finally {
      prf.fill(0);
    }
  },

  async readBackup({ text }) {
    const { vaultId, exportedAt, sealed } = parseKeyBackup(text);
    return { vaultId, made: exportedAt, sealed: sealed?.protection ?? null };
  },

  async restoreBackup({ text, passphrase, phrase, replace }, at) {
    const secret = phrase === undefined ? undefined : phraseToSecret(phrase);
    try {
      await putBack(at, openKeyBackup(parseKeyBackup(text), { passphrase, recoverySecret: secret }), replace);
      return null;
    } finally {
      secret?.fill(0);
    }
  },

  async wraps(_, at) {
    return { keyWraps: (await need(at).refreshManifest()).keyWraps };
  },

  async restoreWraps({ vaultId, keyWraps, replace }, at) {
    await putBack(at, manifestFromWraps(vaultId, keyWraps), replace);
    return null;
  },

  async isVaultPassword({ password }, at) {
    // From the place and not from the open vault: the locked page asks as well, and another tab may have changed
    // the password since this one was unlocked.
    const found = await Vault.inspect(at.backend);
    return { same: found.state === "vault" && verifyPassword(found.manifest, password) };
  },

  async lock(_, at) {
    await lock(at);
    return null;
  },

  /**
   * Validate a phrase without unlocking anything.
   *
   * Runs here rather than on the main thread for the same reason everything else does: the
   * decoded phrase *is* a credential — it unwraps the master key — so it should not be
   * reconstructed in the DOM context just to render a check value. The typed string is
   * unavoidably there; the derived secret does not have to be.
   */
  async phraseCheck({ phrase }) {
    // Counted with the same normaliser the decoder uses, not a naive whitespace split. Pasting a
    // numbered list — "1. random / 2. gap" — is one of the most likely ways a phrase arrives, and
    // splitting on spaces counts that as 48 words and calls a perfectly good phrase invalid.
    const words = phraseWords(phrase).length;
    const expected = PHRASE_WORD_COUNT;
    if (words !== expected) return { words, expected, valid: false };
    try {
      const secret = phraseToSecret(phrase);
      const fingerprint = phraseFingerprint(secret);
      secret.fill(0);
      return { words, expected, valid: true, fingerprint };
    } catch (error) {
      return { words, expected, valid: false, error: describe(error).message };
    }
  },

  // ── files ───────────────────────────────────────────────────────────────────

  async list({ path }, at) {
    const { entries, unreadable } = await need(at).listDetailed(path);
    // The vault's own bookkeeping: trash, import state. Deleting it would delete the trash.
    return { entries: path === "" ? entries.filter((entry) => entry.name !== INTERNAL_DIR) : entries, unreadable: unreadable.length };
  },

  search: async ({ text }, at) => search(await read(at), text, MAX_HITS),
  latest: async ({ count }, at) => latestPhotos(await read(at), count),
  photos: async (_, at) => ({ months: photosByMonth(await read(at)) }),
  documents: async (_, at) => ({ items: documents(await read(at)) }),
  counts: async ({ path }, at) => ({ path, files: countFiles(await read(at), path) }),

  async thumbnail(wanted, at, job) {
    need(at);
    return { picture: await (at.thumbnails as ThumbnailMaker).make(wanted, job.signal) };
  },

  move,
  moveAll: ({ items, into }, at, job) =>
    each(items, job, ({ path, kind }) => move({ from: path, to: join(into, nameOf(path)), kind }, at)),

  async mkdir({ path }, at) {
    await change(at, "shared", (vault) => vault.mkdirp(path), path);
    return null;
  },

  async upload({ items, folders }, at, job) {
    const stored: string[] = [];
    const failures: Failure[] = [];
    const totalBytes = items.reduce((sum, { file }) => sum + file.size, 0);
    let bytes = 0;
    let stopped: string | null = null;

    const { vaultId } = need(at);
    // One at a time for every name, over all tabs. Two of them would race for "name (2)", "name (3)" and so on, and
    // a large file would lose that to small ones until it gives up.
    const inTurn = <T>(path: string, task: () => Promise<T>): Promise<T> =>
      navigator.locks.request(`obscura:name:${vaultId}:${path}`, { signal: job.signal }, task) as Promise<T>;

    const store = async (path: string, file: File): Promise<string> => {
      const before = bytes;
      for (let round = 1; ; round++) {
        bytes = before;
        const watched = async function* () {
          for await (const part of blobStream(file)) {
            if (job.signal.aborted) throw new StoppedError();
            yield part;
            bytes += part.length;
            job.report({ done: stored.length + failures.length, total: items.length, bytes, totalBytes, item: path });
          }
          if (job.signal.aborted) throw new StoppedError();
        };
        try {
          return await inTurn(path, () => change(at, "shared", (vault) => vault.writeStream(path, file.size, watched(), "rename"), path));
        } catch (error) {
          // Another device took the name while this file was on its way. It can be read once more.
          if (!(error instanceof NameTakenError) || round === 5) throw error;
        }
      }
    };

    for (const folder of folders) {
      try {
        await change(at, "shared", (vault) => vault.mkdirp(folder), folder);
      } catch (error) {
        failures.push({ path: folder, reason: describe(error).message });
      }
    }
    const folderFailures = failures.length;
    for (const { path, file } of items) {
      if (job.signal.aborted) break;
      job.report({ done: stored.length + failures.length - folderFailures, total: items.length, bytes, totalBytes, item: path });
      const before = bytes;
      try {
        stored.push(await store(path, file));
      } catch (error) {
        if (job.signal.aborted) break;
        failures.push({ path, reason: describe(error).message });
        if (stopsTheBatch(error)) {
          stopped = describe(error).message;
          break;
        }
      }
      bytes = before + file.size;
    }
    if (job.signal.aborted) stopped = "Stopped.";
    return { stored, failures, stopped, notTried: items.length - stored.length - (failures.length - folderFailures) };
  },

  async download({ path }, at, job) {
    const vault = need(at);
    const { sink, finish } = blobSink();
    let bytes = 0;
    await vault.readStream(path, (chunk) => {
      if (job.signal.aborted) throw new StoppedError();
      sink(chunk);
      bytes += chunk.length;
      job.report({ done: 0, total: 1, bytes, item: path });
    });
    return { blob: await finish("application/octet-stream") };
  },

  bundle: ({ items }, at, job) => archive(only(need(at), items), job),

  remove,
  async removeAll({ items }, at, job) {
    const ids: string[] = [];
    const keptFolders: string[] = [];
    const summary = await each(items, job, async (item) => {
      const removed = await remove(item, at);
      ids.push(...removed.ids);
      keptFolders.push(...removed.keptFolders);
    });
    return { ...summary, ids, keptFolders };
  },

  // ── trash ───────────────────────────────────────────────────────────────────

  async trashList(_, at) {
    return { entries: await listTrash(need(at)) };
  },

  async trashRestore({ ids }, at, job) {
    const paths: string[] = [];
    let failed = 0;
    for (const id of ids) {
      job.report({ done: paths.length + failed, total: ids.length, item: "" });
      try {
        const path = await change(at, "shared", (vault) => restoreFromTrash(vault, id));
        at.index?.touch(path);
        paths.push(path);
      } catch (error) {
        if (stopsTheBatch(error) || ids.length === 1) throw error;
        failed++;
      }
    }
    return { paths, failed };
  },

  async trashPurge({ id }, at) {
    await change(at, "shared", (vault) => purgeFromTrash(vault, id));
    return null;
  },

  trashEmpty: (_, at) => change(at, "exclusive", (vault) => emptyTrash(vault)),

  // ── keys ────────────────────────────────────────────────────────────────────

  async keys(_, at) {
    return { keys: summariseWraps(await need(at).refreshManifest()) };
  },

  async changePassword({ proof, next }, at) {
    // Asks for the current password again; an unlocked handle is not proof of knowing it, and this
    // session may have been opened by a passkey.
    if ("password" in proof) {
      const { password } = proof;
      return {
        oldVersionsRemain: await attempt("That is not the current password.", () =>
          change(at, "exclusive", (vault) => vault.changePassword(password, next)),
        ),
      };
    }
    const secret = phraseToSecret(proof.phrase);
    try {
      return { oldVersionsRemain: await attempt(OTHER_PHRASE, () => change(at, "exclusive", (vault) => vault.resetPassword(secret, next))) };
    } finally {
      secret.fill(0);
    }
  },

  async addPasskey({ credentialId, prfOutput, label }, at) {
    const prf = new Uint8Array(prfOutput);
    try {
      await change(at, "exclusive", (vault) => vault.addPasskey(prf, credentialId, label));
    } finally {
      prf.fill(0);
    }
    return null;
  },

  async replacePhrase(_, at) {
    const { recoverySecret, oldVersionsRemain } = await change(at, "exclusive", (vault) => vault.replaceRecovery());
    return { ...newPhrase(recoverySecret), oldVersionsRemain };
  },

  async revokeKey({ id }, at) {
    return { oldVersionsRemain: await change(at, "exclusive", (vault) => vault.revokeWrap(id)) };
  },

  async keyBackup({ protection }, at) {
    // Sealing is the only thing that actually helps a file someone else is holding. The choice is
    // the user's because it has a real cost: a phrase-sealed backup is unrecoverable without the
    // phrase, which is exactly the situation the backup exists for.
    //
    // The keys as they are stored now. A copy from when the vault was unlocked would seal an old password.
    const manifest = await need(at).refreshManifest();
    if (protection.kind === "none") return { text: createKeyBackup(manifest) };
    if (protection.kind === "password") return { text: createKeyBackup(manifest, { passphrase: protection.passphrase }) };
    const secret = phraseToSecret(protection.phrase);
    try {
      // A backup sealed with some other phrase opens with nothing anybody has. Better to hear about it today.
      const recovery = manifest.keyWraps.find((wrap) => wrap.type === "recovery");
      if (!recovery) throw new Refusal("unlock", "This vault has no recovery phrase.");
      await attempt(OTHER_PHRASE, async () => unlockWithRecovery(recovery, manifest.vaultId, secret).destroy());
      return { text: createKeyBackup(manifest, { recoverySecret: secret }) };
    } finally {
      secret.fill(0);
    }
  },

  // ── check, export, import ───────────────────────────────────────────────────

  async check({ deep }, at, job) {
    const report = await fsck(need(at), {
      deep,
      signal: job.signal,
      onProgress: (checked, path) => job.report({ done: checked, total: 0, item: path }),
    });
    return { report };
  },

  async repair(_, at) {
    const outcome = await change(at, "exclusive", async (vault) => repair(vault, await fsck(vault)));
    at.index?.forget();
    return { repaired: outcome.repaired.length, skipped: outcome.skipped.length };
  },

  export: (_, at, job) => archive(need(at), job),

  async importTakeout({ file }, at, job) {
    const { vaultId } = need(at);
    // One at a time per vault: two imports would each save their own idea of how far they are.
    return (await navigator.locks.request(`obscura:import:${vaultId}`, { ifAvailable: true }, async (free) => {
      if (!free) throw new Refusal("busy", "Another tab is importing into this vault. Try again when it is done.");
      return change(at, "shared", async (vault) => {
        // State lives in the vault, not in this worker, so an import survives a closed tab and can be
        // continued from a different machine.
        const { checkpoint, index } = await loadState(vault);
        return importArchive(vault, blobSource(file), file.name, checkpoint, index, {
          signal: job.signal,
          onProgress: ({ entry, processed, total }) => job.report({ done: processed, total, item: entry }),
        }).finally(() => at.index?.forget());
      });
    })) as Result<"importTakeout">;
  },

  async answer({ ask, token }) {
    questions.get(ask)?.(token);
    questions.delete(ask);
    return null;
  },

  async cancel({ job }, at) {
    const running = at.jobs.get(job);
    running?.stop();
    return null;
  },
};

// ── messages ──────────────────────────────────────────────────────────────────

const post = (reply: Reply): void => (self as unknown as DedicatedWorkerGlobalScope).postMessage(reply);

/** Progress goes out a few times a second. Every chunk of every file would keep the page busy redrawing. */
function reporter(id: number): (progress: Progress) => void {
  let last = 0;
  return (progress) => {
    const now = performance.now();
    if (now - last < 100) return;
    last = now;
    post({ id, progress });
  };
}

async function answer<K extends CallName>({ id, session, name, params }: Request<K>): Promise<Result<K>> {
  const stopper = new AbortController();
  const job: Job = { id, long: JOBS.has(name), signal: stopper.signal, stop: () => stopper.abort(), report: reporter(id) };
  if (PLACELESS.has(name)) return handlers[name](params, undefined as never, job);
  const at = place;
  if (!at || at.session !== session) throw otherVault();
  at.jobs.set(id, job);
  try {
    return await handlers[name](params, at, job);
  } finally {
    at.jobs.delete(id);
  }
}

self.addEventListener("message", (event: MessageEvent<Request>) => {
  const request = event.data;
  answer(request).then(
    (result) => post({ id: request.id, result }),
    (error: unknown) => post({ id: request.id, error: describe(error) }),
  );
});
