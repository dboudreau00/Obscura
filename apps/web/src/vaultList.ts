/**
 * The vaults this browser knows, and where they are.
 *
 * `localStorage`, deliberately — **not** the server. The list holds names and folder names, which is exactly
 * the metadata the zero-knowledge design promises not to hand over. A vault called "medical" is a fact about
 * the user; storing it server-side would quietly undo the pitch. The cost is that a new device starts empty
 * and the user adds their vaults again.
 *
 * A picked folder is an object and not a text, so it lives in IndexedDB and the list has the key to it.
 *
 * Every change starts from what is stored, because another tab may have changed it since.
 */

import { BucketRegistry, createBucket, type BucketBackendConfig, type BucketDefinition } from "@obscura/crypto-core";

import { googleToken } from "./google.ts";
import type { Home } from "./protocol.ts";

const STORAGE_KEY = "obscura.buckets.v1";
const LAST_KEY = `${STORAGE_KEY}.active`;

export type VaultEntry = BucketDefinition;

function read(): BucketRegistry {
  const raw = localStorage.getItem(STORAGE_KEY);
  if (raw) {
    try {
      const known = BucketRegistry.parse(raw);
      // Earlier versions listed vaults that were only ever in memory. They ended with their tab.
      return new BucketRegistry(known.list().filter((entry) => entry.backend.kind !== "memory"));
    } catch {
      // A list we cannot read must not lock the user out of the app. Their vaults are unaffected: those in
      // this browser are found again below, and the others can be added again with nothing lost.
    }
  }
  return new BucketRegistry();
}

function change(edit: (registry: BucketRegistry) => void): void {
  const registry = read();
  edit(registry);
  localStorage.setItem(STORAGE_KEY, registry.serialize());
}

export const listVaults = (): readonly VaultEntry[] => read().list();

/** Tell when another tab has changed the list. */
export function onListChanged(listener: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === STORAGE_KEY) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => window.removeEventListener("storage", onStorage);
}

export function addVault(wantedName: string, backend: BucketBackendConfig): VaultEntry {
  const taken = new Set(listVaults().map((entry) => entry.name.toLowerCase()));
  let name = wantedName;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${wantedName} ${n}`;
  const entry = createBucket(name, "files", backend);
  change((registry) => registry.add(entry));
  return entry;
}

export function updateVault(id: string, changes: Partial<Omit<VaultEntry, "id">>): void {
  change((registry) => registry.update(id, changes));
}

/**
 * Take a vault off the list.
 *
 * One in a folder or in Google Drive stays where it is and can be added again. One in this browser is deleted
 * with everything in it, because off the list nobody could reach it any more. The caller has asked first.
 */
export async function removeVault(entry: VaultEntry): Promise<void> {
  const { backend } = entry;
  if (backend.kind === "browser") {
    await (await browserVaults()).removeEntry(backend.directory, { recursive: true }).catch((error: unknown) => {
      if (!(error instanceof DOMException && error.name === "NotFoundError")) throw error;
    });
  }
  change((registry) => registry.remove(entry.id));
  if (backend.kind === "folder") await folders("readwrite", (store) => store.delete(backend.key));
}

export const lastVaultId = (): string | null => localStorage.getItem(LAST_KEY);
export function rememberLast(id: string | null): void {
  if (id) localStorage.setItem(LAST_KEY, id);
  else localStorage.removeItem(LAST_KEY);
}

// ── picked folders ────────────────────────────────────────────────────────────

function folders<T>(mode: IDBTransactionMode, task: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const opening = indexedDB.open("obscura", 1);
    opening.onupgradeneeded = () => opening.result.createObjectStore("folders");
    opening.onerror = () => reject(opening.error);
    opening.onsuccess = () => {
      const db = opening.result;
      const transaction = db.transaction("folders", mode);
      const request = task(transaction.objectStore("folders"));
      transaction.oncomplete = () => {
        db.close();
        resolve(request.result);
      };
      transaction.onabort = () => {
        db.close();
        reject(transaction.error);
      };
    };
  });
}

/** Chrome and Edge, on a computer or an Android phone. Not in Firefox or Safari. */
export const canPickFolder = (): boolean => "showDirectoryPicker" in window;

type Picker = (options: { id: string; mode: "readwrite" }) => Promise<FileSystemDirectoryHandle>;
type WithPermission = FileSystemDirectoryHandle & {
  queryPermission(descriptor: { mode: "readwrite" }): Promise<PermissionState>;
  requestPermission(descriptor: { mode: "readwrite" }): Promise<PermissionState>;
};

/** Let the person pick a folder. Null when they changed their mind. */
export async function pickFolder(): Promise<FileSystemDirectoryHandle | null> {
  try {
    return await (window as unknown as { showDirectoryPicker: Picker }).showDirectoryPicker({ id: "obscura-vault", mode: "readwrite" });
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") return null;
    throw error;
  }
}

export async function saveFolder(handle: FileSystemDirectoryHandle): Promise<BucketBackendConfig> {
  const key = crypto.randomUUID();
  await folders("readwrite", (store) => store.put(handle, key));
  return { kind: "folder", name: handle.name, key };
}

const loadFolder = (key: string): Promise<FileSystemDirectoryHandle | undefined> =>
  folders<FileSystemDirectoryHandle | undefined>("readonly", (store) => store.get(key) as IDBRequest<FileSystemDirectoryHandle | undefined>);

/** The vault on the list that is kept in this very folder, however it was picked. */
export async function vaultInFolder(handle: FileSystemDirectoryHandle): Promise<VaultEntry | null> {
  for (const entry of listVaults()) {
    if (entry.backend.kind !== "folder") continue;
    if (await (await loadFolder(entry.backend.key))?.isSameEntry(handle)) return entry;
  }
  return null;
}

export type Access =
  | { state: "ready"; home: Home }
  /** The browser wants a click before it opens this folder again. */
  | { state: "ask"; request: () => Promise<boolean> }
  /** The browser has lost the folder. It has to be picked again. */
  | { state: "lost" }
  /** Somebody has to sign in to Google first. */
  | { state: "google" };

/** What it takes to open a vault on the list. */
export async function accessTo(entry: VaultEntry): Promise<Access> {
  switch (entry.backend.kind) {
    case "browser":
      return { state: "ready", home: { kind: "browser", directory: entry.backend.directory, create: entry.vaultId === null } };
    case "drive": {
      const token = googleToken();
      if (!token) return { state: "google" };
      const { rootFolderName: folderName, rootFolderId: folderId } = entry.backend;
      return { state: "ready", home: { kind: "drive", folderName, folderId, token } };
    }
    case "folder": {
      const handle = (await loadFolder(entry.backend.key)) as WithPermission | undefined;
      if (!handle) return { state: "lost" };
      if ((await handle.queryPermission({ mode: "readwrite" })) === "granted") {
        return { state: "ready", home: { kind: "folder", handle } };
      }
      return { state: "ask", request: async () => (await handle.requestPermission({ mode: "readwrite" })) === "granted" };
    }
    default:
      return { state: "lost" };
  }
}

// ── the browser's own storage ─────────────────────────────────────────────────

export const canStoreInBrowser = (): boolean => typeof navigator.storage?.getDirectory === "function";

async function browserVaults(): Promise<FileSystemDirectoryHandle> {
  return (await navigator.storage.getDirectory()).getDirectoryHandle("vaults", { create: true });
}

/**
 * Put vaults back on the list that are in this browser's storage and not on it.
 *
 * Nothing in there may be out of reach: it takes up room, it is somebody's files, and no other program can
 * get at it.
 */
export async function findLostVaults(): Promise<number> {
  if (!canStoreInBrowser()) return 0;
  const known = new Set(listVaults().flatMap((entry) => (entry.backend.kind === "browser" ? [entry.backend.directory] : [])));
  let found = 0;
  for await (const [directory, handle] of (await browserVaults()).entries()) {
    if (handle.kind !== "directory" || known.has(directory)) continue;
    const { value: something } = await (handle as FileSystemDirectoryHandle).keys().next();
    if (something === undefined) continue; // picked as a home, and no vault was ever created
    addVault("Vault in this browser", { kind: "browser", directory });
    found++;
  }
  return found;
}
