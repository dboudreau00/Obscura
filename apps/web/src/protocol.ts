/**
 * What the page can ask the crypto worker for, and what it gets back. One table, used by both sides.
 *
 * No entry ever returns key material. The recovery phrase is the one secret that crosses, once, because
 * somebody has to write it down.
 */

import type {
  DirEntry,
  ExportSummary,
  FsckReport,
  ImportSummary,
  KeyWrap,
  KeyWrapSummary,
  TrashEntry,
} from "@obscura/crypto-core";

/** Where a vault is kept. */
export type Home =
  /** In this tab's memory. For trying it out. */
  | { kind: "memory" }
  /** In the browser's own storage, in a folder of this name. */
  | { kind: "browser"; directory: string; create: boolean }
  | { kind: "folder"; handle: FileSystemDirectoryHandle }
  | { kind: "drive"; folderName: string; folderId?: string; token: string };

export interface Place {
  /**
   * Number of this opening. Every request about the vault carries it, and the worker refuses one from an
   * earlier opening. Without that, a page that switches vaults during an upload stores the rest of the files
   * in the other vault, under the other key.
   */
  session: number;
  home: Home["kind"];
  state: "empty" | "vault" | "orphaned" | "damaged" | "newer";
  /** From the vault file. Null when there is none that can be read. */
  vaultId: string | null;
  /** Passkeys that open this vault, by credential id. */
  passkeys: string[];
}

export interface Unlocked {
  vaultId: string;
  /**
   * False when the files in this place are not this vault's. A key backup restored into the wrong folder
   * unlocks just as well, and shows nothing to somebody who is looking for their files.
   */
  ownsFiles: boolean;
  /** The Drive folder it is in, to go straight to it next time instead of to another one of the same name. */
  folderId?: string;
}

export interface NewPhrase {
  phrase: string;
  /** The same secret as one string, for a password manager. */
  code: string;
  fingerprint: string;
}

export interface Failure {
  path: string;
  reason: string;
}

/** A search result: an entry with the way to it. */
export type Found = Pick<DirEntry, "kind" | "size" | "modifiedAt"> & { path: string };

/** Photos and videos that belong together. */
export interface Month {
  /** Such as "2026-12". Null where not even the storage knows when they came. */
  month: string | null;
  items: Found[];
}

export interface UploadItem {
  /** Where the file goes, folders included. */
  path: string;
  file: File;
}

export interface UploadSummary {
  stored: string[];
  failures: Failure[];
  /** Why the rest was not tried: the vault was locked, the disk is full, somebody pressed Stop. */
  stopped: string | null;
  notTried: number;
}

/** What became of something that was done with several files, one after the other. */
export interface WorkSummary {
  /** The paths of those that it worked for. */
  done: string[];
  failures: Failure[];
  /** Why the rest was not tried. */
  stopped: string | null;
}

export type BackupProtection =
  | { kind: "none" }
  | { kind: "password"; passphrase: string }
  | { kind: "phrase"; phrase: string };

/** Name → what goes in, what comes out. */
export interface Calls {
  open: [{ home: Home }, Place];
  /** Look at the same place again, after something else has changed it. */
  look: [object, Place];
  /** Forget the keys of whatever is open. For a page that is going away or has broken. */
  shut: [object, null];

  create: [{ password: string }, NewPhrase & Unlocked];
  unlock: [{ password: string }, Unlocked];
  unlockWithPhrase: [{ phrase: string }, Unlocked];
  unlockWithPasskey: [{ credentialId: string; prfOutput: ArrayBuffer }, Unlocked];

  /** What a key backup says about itself before it is opened. */
  readBackup: [{ text: string }, { vaultId: string; made: string; sealed: "password" | "phrase" | null }];
  /**
   * Put the vault file from a key backup in place. Refused with "vault-exists" while there is one, unless
   * `replace`: an older backup brings back passwords that were changed since.
   */
  restoreBackup: [{ text: string; passphrase?: string; phrase?: string; replace: boolean }, null];
  /** Forgets the keys at once, whatever is running. */
  lock: [object, null];

  /** The wrapped keys as they are stored now, for the copy in an account. They open nothing by themselves. */
  wraps: [object, { keyWraps: KeyWrap[] }];
  /** Build the vault file again from such a copy. `replace` as in restoreBackup. */
  restoreWraps: [{ vaultId: string; keyWraps: KeyWrap[]; replace: boolean }, null];
  /** Whether this is the password of the vault in this place, which no server should ever be given. */
  isVaultPassword: [{ password: string }, { same: boolean }];

  phraseCheck: [
    { phrase: string },
    { words: number; expected: number; valid: boolean; fingerprint?: string; error?: string },
  ];

  list: [{ path: string }, { entries: DirEntry[]; unreadable: number }];
  /** Everything in the vault with this in its name. */
  search: [{ text: string }, { hits: Found[]; more: boolean }];

  // What is made from a look at the whole vault. The first of these takes as long as that look does.

  /** The newest photos wherever they are, and how many there are. */
  latest: [{ count: number }, { items: Found[]; total: number }];
  /** Every photo and video. */
  photos: [object, { months: Month[] }];
  /** Every other file, the newest first. */
  documents: [object, { items: Found[] }];
  /** How many files are in each folder of this one, with everything further down. By the name of the folder. */
  counts: [{ path: string }, { path: string; files: Map<string, number> }];

  /**
   * A small picture, cut to the shape that was asked for. Null when this file does not get one. Rejects when it was
   * stopped before its turn: that is no error, somebody has scrolled on.
   */
  thumbnail: [
    { path: string; size?: number; modifiedAt?: number; width: number; height: number },
    { picture: Blob | null },
  ];

  mkdir: [{ path: string }, null];
  /** Rename or move. Never onto something that is there already. */
  move: [{ from: string; to: string; kind: DirEntry["kind"] }, null];
  moveAll: [{ items: Array<Pick<Found, "path" | "kind">>; into: string }, WorkSummary];
  upload: [{ items: UploadItem[]; folders: string[] }, UploadSummary];
  download: [{ path: string }, { blob: Blob }];
  /** Several files and folders as one .zip. */
  bundle: [{ items: Array<Pick<Found, "path" | "kind" | "size">> }, { summary: ExportSummary; blob: Blob }];
  /** Into the trash, a folder with everything in it. Answers what to restore to undo it. */
  remove: [{ path: string; kind: DirEntry["kind"] }, { ids: string[]; keptFolders: string[] }];
  removeAll: [{ items: Array<Pick<Found, "path" | "kind">> }, WorkSummary & { ids: string[]; keptFolders: string[] }];

  trashList: [object, { entries: TrashEntry[] }];
  /** `failed` could not be brought back. Alone it is an error, but the others of an undo must not stay in the trash. */
  trashRestore: [{ ids: string[] }, { paths: string[]; failed: number }];
  trashPurge: [{ id: string }, null];
  trashEmpty: [object, { purged: number; reclaimedBytes: number; failed: number }];

  keys: [object, { keys: KeyWrapSummary[] }];
  /** `proof` is the current password, or the phrase when it was forgotten. */
  changePassword: [{ proof: { password: string } | { phrase: string }; next: string }, { oldVersionsRemain: boolean }];
  addPasskey: [{ credentialId: string; prfOutput: ArrayBuffer; label: string }, null];
  replacePhrase: [object, NewPhrase & { oldVersionsRemain: boolean }];
  revokeKey: [{ id: string }, { oldVersionsRemain: boolean }];
  keyBackup: [{ protection: BackupProtection }, { text: string }];

  check: [{ deep: boolean }, { report: FsckReport }];
  repair: [object, { repaired: number; skipped: number }];
  export: [object, { summary: ExportSummary; blob: Blob }];
  importTakeout: [{ file: File }, ImportSummary];

  /** The answer to an `ask` of the worker. Null when the person did not want to sign in. */
  answer: [{ ask: number; token: string | null }, null];

  /** Ask a running job to stop. It answers its own call when it has. */
  cancel: [{ job: number }, null];
}

export type CallName = keyof Calls;
export type Params<K extends CallName> = Calls[K][0];
export type Result<K extends CallName> = Calls[K][1];

/** How far a long job is. `total` is 0 while it is not known. */
export interface Progress {
  done: number;
  total: number;
  /** Bytes, where a job counts those as well. */
  bytes?: number;
  totalBytes?: number;
  /** What it is working on. */
  item: string;
}

export interface Request<K extends CallName = CallName> {
  id: number;
  session: number | null;
  name: K;
  params: Params<K>;
}

export type Reply =
  | { id: number; result: unknown }
  | { id: number; error: { code: string; message: string } }
  | { id: number; progress: Progress }
  /** Google does not accept the token any more. Whatever needed it waits for the answer and then goes on. */
  | { ask: number }
  /** Another tab or another device has changed something in the open vault with this session. */
  | { news: number };
