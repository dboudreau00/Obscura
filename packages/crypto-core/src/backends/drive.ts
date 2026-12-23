/**
 * Google Drive storage backend.
 *
 * Scope: `https://www.googleapis.com/auth/drive.file` **only**. It is non-restricted (no annual CASA
 * assessment) and covers files this app creates plus files the user hands it via Google Picker.
 * Never widen it — see docs/RESEARCH.md §1.2.
 *
 * Drive has no real directory semantics; folders are just files with a folder MIME type, addressed
 * by opaque `fileId`. So the flat OBSCURA-1 paths (`d/AB/CDEF…/name.obs`) are mapped onto a lazily
 * created folder hierarchy, with an aggressive path→fileId cache, because folder lookups otherwise
 * dominate latency on every single read.
 *
 * `fetch` is injected rather than imported so the whole adapter is testable against a fake Drive
 * without network access or credentials.
 */

import { NotFoundError, ObscuraError } from "../errors.ts";
import type { StorageBackend } from "../types.ts";
import type { Revision, RevisionCapableBackend } from "../inplace.ts";

const DRIVE_FILES = "https://www.googleapis.com/drive/v3/files";
const DRIVE_UPLOAD = "https://www.googleapis.com/upload/drive/v3/files";
const FOLDER_MIME = "application/vnd.google-apps.folder";
/** Opaque to Drive; keeps our blobs from being previewed or transcoded by anything. */
const BLOB_MIME = "application/octet-stream";
/** Above this, use a resumable session so a dropped mobile connection can continue. */
const RESUMABLE_THRESHOLD = 5 * 1024 * 1024;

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
  /** Returns a valid OAuth access token, refreshing as needed. Called per request. */
  getAccessToken: () => Promise<string>;
  /** fileId of the vault root folder. Created by {@link GoogleDriveBackend.ensureRoot} if absent. */
  rootFolderId?: string;
  fetchImpl?: FetchLike;
  /** Name of the root folder to create when `rootFolderId` is not supplied. */
  rootFolderName?: string;
}

interface DriveFile {
  id: string;
  name: string;
  mimeType?: string;
  size?: string;
  trashed?: boolean;
}

export class GoogleDriveBackend implements StorageBackend, RevisionCapableBackend {
  readonly kind = "googleDrive";

  private readonly getAccessToken: () => Promise<string>;
  private readonly fetchImpl: FetchLike;
  private readonly rootFolderName: string;
  private rootFolderId: string | undefined;

  /** path → fileId. Folder resolution is the dominant cost without this. */
  private readonly pathCache = new Map<string, string>();
  /** Serialises concurrent creation of the same folder, which would otherwise duplicate it. */
  private readonly inflightFolders = new Map<string, Promise<string>>();

  constructor(options: GoogleDriveBackendOptions) {
    this.getAccessToken = options.getAccessToken;
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.rootFolderId = options.rootFolderId;
    this.rootFolderName = options.rootFolderName ?? "Obscura";
  }

  // ── HTTP plumbing ──────────────────────────────────────────────────────────

  private async request(url: string, init: RequestInit = {}): Promise<Response> {
    const token = await this.getAccessToken();
    const headers = new Headers(init.headers);
    headers.set("authorization", `Bearer ${token}`);

    const response = await this.fetchImpl(url, { ...init, headers });
    if (response.status === 401) {
      throw new ObscuraError("Drive rejected the access token (401) — re-authorise the account");
    }
    if (response.status === 403) {
      const body = await response.text().catch(() => "");
      // Distinguishing quota exhaustion from a scope problem matters: one is the user's storage
      // being full, the other is a bug in what we asked for.
      throw new ObscuraError(
        body.includes("storageQuotaExceeded")
          ? "Google Drive storage quota exceeded"
          : `Drive refused the request (403). Check the drive.file scope. ${body.slice(0, 200)}`,
      );
    }
    return response;
  }

  private async requestJson<T>(url: string, init: RequestInit = {}): Promise<T> {
    const response = await this.request(url, init);
    if (!response.ok) {
      throw new ObscuraError(`Drive ${init.method ?? "GET"} failed (${response.status})`);
    }
    return (await response.json()) as T;
  }

  /** Drive query strings are single-quoted; an unescaped quote in a name would break the query. */
  private static escapeQuery(value: string): string {
    return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
  }

  // ── Folder resolution ──────────────────────────────────────────────────────

  async ensureRoot(): Promise<string> {
    if (this.rootFolderId) return this.rootFolderId;

    const query = `name='${GoogleDriveBackend.escapeQuery(this.rootFolderName)}' and mimeType='${FOLDER_MIME}' and trashed=false`;
    const found = await this.requestJson<{ files: DriveFile[] }>(
      `${DRIVE_FILES}?q=${encodeURIComponent(query)}&fields=files(id,name)&spaces=drive`,
    );
    const existing = found.files[0];
    if (existing) {
      this.rootFolderId = existing.id;
      return existing.id;
    }

    const created = await this.requestJson<DriveFile>(DRIVE_FILES, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: this.rootFolderName, mimeType: FOLDER_MIME }),
    });
    this.rootFolderId = created.id;
    return created.id;
  }

  private async findChild(parentId: string, name: string): Promise<DriveFile | null> {
    const query = `'${parentId}' in parents and name='${GoogleDriveBackend.escapeQuery(name)}' and trashed=false`;
    const result = await this.requestJson<{ files: DriveFile[] }>(
      `${DRIVE_FILES}?q=${encodeURIComponent(query)}&fields=files(id,name,mimeType,size)&spaces=drive`,
    );
    return result.files[0] ?? null;
  }

  private async ensureFolder(parentId: string, name: string, cacheKey: string): Promise<string> {
    const cached = this.pathCache.get(cacheKey);
    if (cached) return cached;

    const inflight = this.inflightFolders.get(cacheKey);
    if (inflight) return inflight;

    const task = (async () => {
      const existing = await this.findChild(parentId, name);
      if (existing) {
        this.pathCache.set(cacheKey, existing.id);
        return existing.id;
      }
      const created = await this.requestJson<DriveFile>(DRIVE_FILES, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name, mimeType: FOLDER_MIME, parents: [parentId] }),
      });
      this.pathCache.set(cacheKey, created.id);
      return created.id;
    })();

    this.inflightFolders.set(cacheKey, task);
    try {
      return await task;
    } finally {
      this.inflightFolders.delete(cacheKey);
    }
  }

  /** Resolve `a/b/c` to the fileId of its parent folder, creating folders when `create` is set. */
  private async resolveParent(path: string, create: boolean): Promise<string | null> {
    const segments = path.split("/").filter(Boolean);
    let parentId = await this.ensureRoot();
    let cacheKey = "";

    for (const segment of segments.slice(0, -1)) {
      cacheKey = cacheKey ? `${cacheKey}/${segment}` : segment;
      if (create) {
        parentId = await this.ensureFolder(parentId, segment, cacheKey);
      } else {
        const cached = this.pathCache.get(cacheKey);
        if (cached) {
          parentId = cached;
          continue;
        }
        const found = await this.findChild(parentId, segment);
        if (!found) return null;
        this.pathCache.set(cacheKey, found.id);
        parentId = found.id;
      }
    }
    return parentId;
  }

  private async findFile(path: string): Promise<DriveFile | null> {
    const cachedId = this.pathCache.get(`file:${path}`);
    const parentId = await this.resolveParent(path, false);
    if (!parentId) return null;
    const name = path.split("/").filter(Boolean).pop();
    if (!name) return null;

    const found = await this.findChild(parentId, name);
    if (found) this.pathCache.set(`file:${path}`, found.id);
    else if (cachedId) this.pathCache.delete(`file:${path}`);
    return found;
  }

  // ── StorageBackend ─────────────────────────────────────────────────────────

  async put(path: string, data: Uint8Array): Promise<void> {
    const parentId = await this.resolveParent(path, true);
    if (!parentId) throw new ObscuraError(`could not resolve parent folder for ${path}`);
    const name = path.split("/").filter(Boolean).pop() as string;

    const existing = await this.findChild(parentId, name);
    if (existing) {
      await this.updateContent(existing.id, data);
      return;
    }

    const metadata = { name, parents: [parentId], mimeType: BLOB_MIME };
    const created =
      data.length >= RESUMABLE_THRESHOLD
        ? await this.resumableUpload(metadata, data, null)
        : await this.multipartUpload(metadata, data);
    this.pathCache.set(`file:${path}`, created.id);
  }

  private async multipartUpload(metadata: object, data: Uint8Array): Promise<DriveFile> {
    const boundary = `obscura${Math.random().toString(36).slice(2)}`;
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

    return this.requestJson<DriveFile>(`${DRIVE_UPLOAD}?uploadType=multipart&fields=id,name,size`, {
      method: "POST",
      headers: { "content-type": `multipart/related; boundary=${boundary}` },
      body: asBody(body),
    });
  }

  /**
   * Resumable upload for large media.
   *
   * `fileId` non-null updates an existing file in place (PATCH), preserving its identity — that is
   * what the in-place migration in inplace.ts depends on.
   */
  private async resumableUpload(
    metadata: object | null,
    data: Uint8Array,
    fileId: string | null,
  ): Promise<DriveFile> {
    const url = fileId
      ? `${DRIVE_UPLOAD}/${fileId}?uploadType=resumable&fields=id,name,size`
      : `${DRIVE_UPLOAD}?uploadType=resumable&fields=id,name,size`;

    const initiate = await this.request(url, {
      method: fileId ? "PATCH" : "POST",
      headers: {
        "content-type": "application/json; charset=UTF-8",
        "x-upload-content-type": BLOB_MIME,
        "x-upload-content-length": String(data.length),
      },
      body: JSON.stringify(metadata ?? {}),
    });
    if (!initiate.ok) {
      throw new ObscuraError(`Drive resumable initiate failed (${initiate.status})`);
    }

    const sessionUrl = initiate.headers.get("location");
    if (!sessionUrl) throw new ObscuraError("Drive did not return a resumable session URL");

    const response = await this.fetchImpl(sessionUrl, {
      method: "PUT",
      headers: {
        "content-type": BLOB_MIME,
        "content-range": `bytes 0-${Math.max(0, data.length - 1)}/${data.length}`,
      },
      body: asBody(data),
    });
    if (!response.ok) throw new ObscuraError(`Drive resumable upload failed (${response.status})`);
    return (await response.json()) as DriveFile;
  }

  async get(path: string, range?: { start: number; end: number }): Promise<Uint8Array> {
    const file = await this.findFile(path);
    if (!file) throw new NotFoundError(`no such object: ${path}`);
    return this.getContentById(file.id, range);
  }

  private async getContentById(
    fileId: string,
    range?: { start: number; end: number },
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = {};
    // Byte-range reads are what make seekable video playback possible against contentRange().
    if (range) headers["range"] = `bytes=${range.start}-${range.end}`;

    const response = await this.request(`${DRIVE_FILES}/${fileId}?alt=media`, { headers });
    if (!response.ok && response.status !== 206) {
      if (response.status === 404) throw new NotFoundError(`no such file: ${fileId}`);
      throw new ObscuraError(`Drive download failed (${response.status})`);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  async list(prefix: string): Promise<string[]> {
    const folderPath = prefix.replace(/\/$/, "");
    const parentId = await this.resolveFolderPath(folderPath);
    if (!parentId) return [];
    return (await this.listFolder(parentId, folderPath)).sort();
  }

  private async listFolder(parentId: string, folderPath: string): Promise<string[]> {
    const out: string[] = [];
    let pageToken: string | undefined;
    do {
      const query = `'${parentId}' in parents and trashed=false`;
      const params = new URLSearchParams({
        q: query,
        fields: "nextPageToken,files(id,name,mimeType,size)",
        pageSize: "1000",
        spaces: "drive",
      });
      if (pageToken) params.set("pageToken", pageToken);

      const page = await this.requestJson<{ files: DriveFile[]; nextPageToken?: string }>(
        `${DRIVE_FILES}?${params}`,
      );
      for (const file of page.files) {
        const path = folderPath ? `${folderPath}/${file.name}` : file.name;
        if (file.mimeType === FOLDER_MIME) {
          this.pathCache.set(path, file.id);
          out.push(...(await this.listFolder(file.id, path)));
          continue;
        }
        out.push(path);
        this.pathCache.set(`file:${path}`, file.id);
      }
      pageToken = page.nextPageToken;
    } while (pageToken);

    return out;
  }

  private async resolveFolderPath(path: string): Promise<string | null> {
    const segments = path.split("/").filter(Boolean);
    let parentId = await this.ensureRoot();
    let cacheKey = "";
    for (const segment of segments) {
      cacheKey = cacheKey ? `${cacheKey}/${segment}` : segment;
      const cached = this.pathCache.get(cacheKey);
      if (cached) {
        parentId = cached;
        continue;
      }
      const found = await this.findChild(parentId, segment);
      if (!found) return null;
      this.pathCache.set(cacheKey, found.id);
      parentId = found.id;
    }
    return parentId;
  }

  async delete(path: string): Promise<void> {
    const file = await this.findFile(path);
    if (!file) return;
    const response = await this.request(`${DRIVE_FILES}/${file.id}`, { method: "DELETE" });
    if (!response.ok && response.status !== 404) {
      throw new ObscuraError(`Drive delete failed (${response.status})`);
    }
    this.pathCache.delete(`file:${path}`);
  }

  async stat(path: string): Promise<{ size: number } | null> {
    const file = await this.findFile(path);
    if (!file) return null;
    if (file.size !== undefined) return { size: Number(file.size) };
    const meta = await this.requestJson<DriveFile>(`${DRIVE_FILES}/${file.id}?fields=size`);
    return { size: Number(meta.size ?? 0) };
  }

  /**
   * Relocate by metadata: rename and reparent in one `files.update`, moving no bytes.
   *
   * This is what makes trashing a 4 GB video cost one request instead of 8 GB of transfer. It also
   * preserves the fileId, so anything holding a link to the object keeps working.
   */
  async move(from: string, to: string): Promise<void> {
    const file = await this.findFile(from);
    if (!file) throw new NotFoundError(`no such object: ${from}`);

    const targetParent = await this.resolveParent(to, true);
    if (!targetParent) throw new ObscuraError(`could not resolve destination folder for ${to}`);
    const sourceParent = await this.resolveParent(from, false);
    const name = to.split("/").filter(Boolean).pop() as string;

    const query = new URLSearchParams({ fields: "id,name,parents", addParents: targetParent });
    // Drive treats parents as a set, so a move is "add the new one, remove the old one" rather
    // than an assignment. Omitting removeParents leaves the file in both folders, which would make
    // a trashed item still appear in its original directory listing.
    if (sourceParent && sourceParent !== targetParent) query.set("removeParents", sourceParent);

    const response = await this.request(`${DRIVE_FILES}/${file.id}?${query.toString()}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) throw new ObscuraError(`Drive move failed (${response.status})`);

    this.pathCache.delete(`file:${from}`);
    this.pathCache.set(`file:${to}`, file.id);
  }

  // ── RevisionCapableBackend (in-place migration) ────────────────────────────

  async getContent(fileId: string): Promise<Uint8Array> {
    return this.getContentById(fileId);
  }

  /** `files.update` with media: replaces bytes, preserves fileId, links, and permissions. */
  async updateContent(fileId: string, data: Uint8Array): Promise<void> {
    if (data.length >= RESUMABLE_THRESHOLD) {
      await this.resumableUpload(null, data, fileId);
      return;
    }
    const response = await this.request(
      `${DRIVE_UPLOAD}/${fileId}?uploadType=media&fields=id,size`,
      { method: "PATCH", headers: { "content-type": BLOB_MIME }, body: asBody(data) },
    );
    if (!response.ok) throw new ObscuraError(`Drive content update failed (${response.status})`);
  }

  async listRevisions(fileId: string): Promise<Revision[]> {
    const result = await this.requestJson<{ revisions?: Array<{ id: string }> }>(
      `${DRIVE_FILES}/${fileId}/revisions?fields=revisions(id)`,
    );
    const revisions = result.revisions ?? [];
    // Drive returns revisions oldest-first; the last is the current content.
    return revisions.map((revision, index) => ({
      id: revision.id,
      isHead: index === revisions.length - 1,
    }));
  }

  /**
   * Delete a revision.
   *
   * Only works for binary blob files. Drive refuses for Google Workspace documents and for the head
   * revision — both are surfaced as clear errors rather than silent no-ops, because a migration
   * that believes it purged plaintext when it did not is the worst possible failure here.
   */
  async deleteRevision(fileId: string, revisionId: string): Promise<void> {
    const response = await this.request(`${DRIVE_FILES}/${fileId}/revisions/${revisionId}`, {
      method: "DELETE",
    });
    if (!response.ok && response.status !== 404) {
      throw new ObscuraError(
        `Drive revision delete failed (${response.status}) — Workspace documents and the head ` +
          `revision cannot be deleted, so the plaintext may still be recoverable from history`,
      );
    }
  }

  /** Clears the path→fileId cache. Call after external changes to the Drive folder. */
  invalidateCache(): void {
    this.pathCache.clear();
  }
}
