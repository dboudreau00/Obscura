/**
 * An in-memory fake of the Google Drive v3 API, sufficient to exercise the real backend adapter.
 *
 * This is the difference between "the Drive code compiles" and "the Drive code is correct": the
 * adapter runs its actual URL construction, query escaping, multipart bodies, resumable handshake,
 * Range headers, and revision handling against something that behaves like Drive.
 *
 * A fake that is kinder than the real thing hides bugs, and an earlier version of this one did: it
 * accepted a move and ignored it, never paged, and always listed in the same order. So wherever Google's
 * documentation leaves something open, this picks the answer that is least convenient for the caller:
 *
 *  - only the `fields` that were asked for come back;
 *  - lists come in pages, newest first unless an order was requested, revisions included;
 *  - names are not unique, and nothing prevents two files or folders with the same one;
 *  - a resumable session takes 256 KiB multiples only and may keep less than it was sent;
 *  - every request except an upload to a session needs a token that is currently valid.
 *
 * What it cannot show is what real Google does beyond its documentation. Nothing here has talked to it.
 */

export interface FakeRevision {
  id: string;
  data: Uint8Array;
  keepForever: boolean;
}

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  revisions: FakeRevision[];
  trashed: boolean;
  createdTime: number;
  modifiedTime: number;
}

interface Session {
  fileId: string | null;
  metadata: Record<string, unknown>;
  total: number;
  received: Uint8Array[];
  size: number;
  /** Set once the last byte arrived, so that asking again gives the same answer. */
  result: FakeFile | null;
}

export type Fault = (request: { method: string; url: URL; headers: Headers }) => Response | "drop" | null;

const FOLDER_MIME = "application/vnd.google-apps.folder";
const UPLOAD_UNIT = 256 * 1024;

/** An error the way Google words it. */
export function googleError(status: number, reason: string, headers: Record<string, string> = {}): Response {
  return new Response(
    JSON.stringify({ error: { code: status, message: reason, errors: [{ domain: "usageLimits", reason, message: reason }] } }),
    { status, headers: { "content-type": "application/json", ...headers } },
  );
}

export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  readonly sessions = new Map<string, Session>();
  /** Tokens that work right now. Null accepts anything, for tests that are not about signing in. */
  tokens: Set<string> | null = null;
  /** Looks at every request first. Answer with a response, or `"drop"` for a connection that breaks. */
  fault: Fault | null = null;
  /** After the request took effect: `true` loses the answer on the way back. */
  loseAnswer: ((request: { method: string; url: URL }) => boolean) | null = null;
  /** Items per page, whatever the caller asked for. Google may return fewer as well. */
  pageSize = 1000;
  /** Bytes a session keeps of one upload request. Google may keep less than it was sent. */
  keepOfPart = Number.POSITIVE_INFINITY;
  /** One of Google's two pages on the subject says that only a revision marked "Keep Forever" can be deleted. */
  deleteNeedsKeepForever = false;
  /** Every request in order, as "METHOD path". */
  readonly log: string[] = [];

  private counter = 0;
  private clock = 0;
  private readonly issuedIds = new Set<string>();

  get requestCount(): number {
    return this.log.length;
  }

  private nextId(prefix = "file"): string {
    return `${prefix}_${++this.counter}`;
  }

  /** The current time, and never the same twice, so that "the oldest" is always one file. */
  private now(): number {
    return (this.clock = Math.max(this.clock + 1, Date.now()));
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  /** Files by name, for assertions. */
  named(name: string): FakeFile[] {
    return [...this.files.values()].filter((file) => file.name === name);
  }

  head(file: FakeFile): Uint8Array {
    return file.revisions[file.revisions.length - 1]?.data ?? new Uint8Array(0);
  }

  // ── what a request sees ─────────────────────────────────────────────────────

  /** The resource with every field it has. Folders have no size, as documented. */
  private resource(file: FakeFile): Record<string, unknown> {
    const folder = file.mimeType === FOLDER_MIME;
    return {
      kind: "drive#file",
      id: file.id,
      name: file.name,
      mimeType: file.mimeType,
      parents: file.parents,
      trashed: file.trashed,
      createdTime: new Date(file.createdTime).toISOString(),
      modifiedTime: new Date(file.modifiedTime).toISOString(),
      ...(folder ? {} : { size: String(this.head(file).length), headRevisionId: file.revisions.at(-1)?.id }),
    };
  }

  /** Pick the fields named in a mask such as `id,name`. */
  private masked(resource: Record<string, unknown>, mask: string | null, fallback = "kind,id,name,mimeType"): Record<string, unknown> {
    const wanted = new Set((mask || fallback).split(",").map((field) => field.trim()));
    if (wanted.has("*")) return resource;
    return Object.fromEntries(Object.entries(resource).filter(([field]) => wanted.has(field)));
  }

  /** One page of a list, with a mask such as `nextPageToken,files(id,size)`. */
  private page<T>(url: URL, items: T[], name: string, show: (item: T, mask: string | null) => Record<string, unknown>): Response {
    const fields = url.searchParams.get("fields");
    const inner = fields === null ? null : (new RegExp(`${name}\\(([^)]*)\\)`).exec(fields)?.[1] ?? null);
    const start = Number(url.searchParams.get("pageToken") ?? 0);
    const asked = Number(url.searchParams.get("pageSize") ?? (name === "revisions" ? 200 : 100));
    const size = Math.min(asked, this.pageSize, 1000);
    const next = start + size < items.length ? String(start + size) : undefined;
    const body: Record<string, unknown> = { [name]: items.slice(start, start + size).map((item) => show(item, inner)) };
    // A caller that did not ask for the token does not learn that there is more.
    if (next && (fields === null || /(^|,)nextPageToken(,|$)/.test(fields.replace(/\([^)]*\)/g, "")))) {
      body.nextPageToken = next;
    }
    return this.json(body);
  }

  /** Minimal parser for the subset of Drive query syntax the adapter emits. */
  private matchQuery(query: string, file: FakeFile): boolean {
    if (/trashed\s*=\s*false/.test(query) && file.trashed) return false;

    const parents = [...query.matchAll(/'([^']+)' in parents/g)].map((match) => match[1] as string);
    if (parents.length > 0 && !parents.some((parent) => file.parents.includes(parent))) return false;

    const nameMatch = /name\s*=\s*'((?:[^'\\]|\\.)*)'/.exec(query);
    if (nameMatch) {
      const wanted = (nameMatch[1] as string).replace(/\\(.)/g, "$1");
      if (file.name !== wanted) return false;
    }

    const mimeMatch = /mimeType\s*=\s*'([^']+)'/.exec(query);
    if (mimeMatch && file.mimeType !== mimeMatch[1]) return false;

    return true;
  }

  // ── requests ────────────────────────────────────────────────────────────────

  readonly fetch = async (address: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(address);
    const method = (init.method ?? "GET").toUpperCase();
    const headers = new Headers(init.headers);
    this.log.push(`${method} ${url.pathname}`);

    const injected = this.fault?.({ method, url, headers });
    if (injected === "drop") throw new TypeError("fetch failed");
    if (injected) return injected;

    if (this.tokens && !url.pathname.startsWith("/upload/session/")) {
      const token = /^Bearer (.+)$/.exec(headers.get("authorization") ?? "")?.[1];
      if (!token || !this.tokens.has(token)) return googleError(401, "authError");
    }

    const response = await this.route(url, method, headers, init);
    if (this.loseAnswer?.({ method, url })) throw new TypeError("fetch failed");
    return response;
  };

  private async route(url: URL, method: string, headers: Headers, init: RequestInit): Promise<Response> {
    const path = url.pathname;
    if (path.startsWith("/upload/session/")) return this.session(path, method, headers, init);
    if (path.startsWith("/upload/drive/v3/files")) return this.upload(url, method, headers, init);

    const fields = url.searchParams.get("fields");
    const sent = () => JSON.parse((init.body as string) || "{}") as Record<string, unknown>;

    if (path === "/drive/v3/files/generateIds") {
      const count = Math.min(Number(url.searchParams.get("count") ?? 10), 1000);
      const ids = Array.from({ length: count }, () => this.nextId("gen"));
      for (const id of ids) this.issuedIds.add(id);
      return this.json({ kind: "drive#generatedIds", space: "drive", ids });
    }

    // ── Revisions ─────────────────────────────────────────────────────────
    const revisionMatch = /^\/drive\/v3\/files\/([^/]+)\/revisions(?:\/([^/]+))?$/.exec(path);
    if (revisionMatch) {
      const file = this.files.get(revisionMatch[1] as string);
      if (!file) return googleError(404, "notFound");
      const revisionId = revisionMatch[2];
      if (method === "GET" && !revisionId) {
        return this.page(url, [...file.revisions].reverse(), "revisions", (revision, mask) =>
          this.masked({ kind: "drive#revision", id: revision.id, keepForever: revision.keepForever }, mask, "kind,id"),
        );
      }
      const index = file.revisions.findIndex((revision) => revision.id === revisionId);
      const revision = file.revisions[index];
      if (!revision) return googleError(404, "notFound");
      if (method === "PATCH") {
        const { keepForever } = sent();
        if (typeof keepForever === "boolean") revision.keepForever = keepForever;
        return this.json({ id: revision.id, keepForever: revision.keepForever });
      }
      if (method === "DELETE") {
        // Drive refuses to delete the current content, and so does the fake.
        if (index === file.revisions.length - 1) return googleError(400, "badRequest");
        if (this.deleteNeedsKeepForever && !revision.keepForever) return googleError(403, "insufficientFilePermissions");
        file.revisions.splice(index, 1);
        return new Response(null, { status: 204 });
      }
    }

    // ── Files ─────────────────────────────────────────────────────────────
    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (fileMatch) {
      const file = this.files.get(fileMatch[1] as string);
      if (!file) return googleError(404, "notFound");
      if (method === "DELETE") {
        this.remove(file.id);
        return new Response(null, { status: 204 });
      }
      if (method === "PATCH") {
        const { name, trashed } = sent();
        const ids = (param: string) => (url.searchParams.get(param) ?? "").split(",").filter(Boolean);
        const added = ids("addParents");
        if (added.some((id) => !this.files.has(id))) return googleError(404, "notFound");
        const parents = new Set(file.parents.filter((id) => !ids("removeParents").includes(id)).concat(added));
        // A file can only have one parent, so adding a second without removing the first is refused.
        if (parents.size > 1) return googleError(403, "multipleParentsNotSupported");
        file.parents = [...parents];
        if (typeof name === "string") file.name = name;
        if (typeof trashed === "boolean") file.trashed = trashed;
        file.modifiedTime = this.now();
        return this.json(this.masked(this.resource(file), fields));
      }
      if (url.searchParams.get("alt") === "media") return this.download(file, headers.get("range"));
      return this.json(this.masked(this.resource(file), fields));
    }

    if (path === "/drive/v3/files") {
      if (method === "POST") return this.create(sent(), new Uint8Array(0), fields);
      const query = url.searchParams.get("q") ?? "";
      const matches = [...this.files.values()].filter((file) => this.matchQuery(query, file));
      const oldestFirst = url.searchParams.get("orderBy") === "createdTime";
      matches.sort((a, b) => (oldestFirst ? 1 : -1) * (a.createdTime - b.createdTime));
      return this.page(url, matches, "files", (file, mask) => this.masked(this.resource(file), mask));
    }

    return new Response(`unhandled: ${method} ${path}`, { status: 501 });
  }

  private download(file: FakeFile, range: string | null): Response {
    const data = this.head(file);
    const match = /^bytes=(\d+)-(\d+)$/.exec(range ?? "");
    if (!match) return new Response(new Uint8Array(data), { status: 200 });
    const [start, end] = [Number(match[1]), Number(match[2])];
    if (start >= data.length) return googleError(416, "requestedRangeNotSatisfiable");
    return new Response(new Uint8Array(data.subarray(start, end + 1)), { status: 206 });
  }

  // ── uploads ─────────────────────────────────────────────────────────────────

  private async upload(url: URL, method: string, headers: Headers, init: RequestInit): Promise<Response> {
    const uploadType = url.searchParams.get("uploadType");
    const fields = url.searchParams.get("fields");
    const fileId = url.pathname.replace("/upload/drive/v3/files", "").replace(/^\//, "") || null;
    if (fileId && !this.files.has(fileId)) return googleError(404, "notFound");

    if (uploadType === "resumable") {
      const metadata = JSON.parse((init.body as string) || "{}") as Record<string, unknown>;
      const refused = fileId ? null : this.refuse(metadata);
      if (refused) return refused;
      const id = this.nextId("sess");
      const total = Number(headers.get("x-upload-content-length") ?? Number.NaN);
      this.sessions.set(id, { fileId, metadata, total, received: [], size: 0, result: null });
      return new Response(null, {
        status: 200,
        headers: { location: `https://www.googleapis.com/upload/session/${id}` },
      });
    }

    if (uploadType === "media" && method === "PATCH" && fileId) {
      const file = this.files.get(fileId) as FakeFile;
      this.addRevision(file, await bodyBytes(init.body));
      return this.json(this.masked(this.resource(file), fields));
    }

    if (uploadType === "multipart" && method === "POST") {
      const { metadata, data } = await parseMultipart(headers, init);
      return this.create(metadata, data, fields);
    }
    return new Response(`unhandled upload: ${method} ${uploadType}`, { status: 501 });
  }

  /** One request to a resumable session: more bytes, or none at all to ask how far it got. */
  private async session(path: string, method: string, headers: Headers, init: RequestInit): Promise<Response> {
    const session = this.sessions.get(path.slice("/upload/session/".length));
    if (!session) return googleError(404, "notFound");
    if (method !== "PUT") return new Response("method not allowed", { status: 405 });
    const finished = (file: FakeFile) =>
      this.json(this.masked(this.resource(file), "id,name,mimeType,size,createdTime,modifiedTime"));
    if (session.result) return finished(session.result);

    const body = await bodyBytes(init.body);
    const range = headers.get("content-range") ?? "";
    const part = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(range);
    if (part) {
      const [start, end, total] = [Number(part[1]), Number(part[2]), Number(part[3])];
      if (total !== session.total || end - start + 1 !== body.length) return googleError(400, "badRequest");
      if (start > session.size) return googleError(400, "badRequest"); // a gap would corrupt the file
      if (end + 1 !== total && body.length % UPLOAD_UNIT !== 0) return googleError(400, "badRequest");
      // Bytes it already has are skipped; of the rest it may keep less than it was given.
      const fresh = body.subarray(session.size - start);
      const kept = fresh.subarray(0, Math.min(fresh.length, this.keepOfPart));
      session.received.push(kept.slice());
      session.size += kept.length;
    } else if (range !== `bytes */${session.total}`) {
      return googleError(400, "badRequest");
    }

    if (session.size < session.total) {
      return new Response(null, {
        status: 308,
        headers: session.size > 0 ? { range: `bytes=0-${session.size - 1}` } : {},
      });
    }
    const data = joined(session.received);
    if (session.fileId) {
      const file = this.files.get(session.fileId);
      if (!file) return googleError(404, "notFound");
      this.addRevision(file, data);
      session.result = file;
    } else {
      session.result = this.newFile(session.metadata, data);
    }
    return finished(session.result);
  }

  // ── state ───────────────────────────────────────────────────────────────────

  /** What Drive would say to metadata it cannot use, or null. */
  private refuse(metadata: Record<string, unknown>): Response | null {
    const id = metadata.id;
    if (typeof id === "string") {
      if (this.files.has(id)) return googleError(409, "fileIdInUse");
      if (!this.issuedIds.has(id)) return googleError(400, "invalid");
    }
    const parents = (metadata.parents as string[] | undefined) ?? [];
    return parents.some((parent) => !this.files.has(parent)) ? googleError(404, "notFound") : null;
  }

  private create(metadata: Record<string, unknown>, data: Uint8Array, fields: string | null): Response {
    return this.refuse(metadata) ?? this.json(this.masked(this.resource(this.newFile(metadata, data)), fields));
  }

  private newFile(metadata: Record<string, unknown>, data: Uint8Array): FakeFile {
    const at = this.now();
    const file: FakeFile = {
      id: (metadata.id as string | undefined) ?? this.nextId(),
      name: String(metadata.name ?? "Untitled"),
      mimeType: String(metadata.mimeType ?? "application/octet-stream"),
      parents: (metadata.parents as string[] | undefined) ?? [],
      revisions: [{ id: this.nextId("rev"), data: data.slice(), keepForever: false }],
      trashed: false,
      createdTime: at,
      modifiedTime: at,
    };
    this.files.set(file.id, file);
    return file;
  }

  private addRevision(file: FakeFile, data: Uint8Array): void {
    file.revisions.push({ id: this.nextId("rev"), data: data.slice(), keepForever: false });
    file.modifiedTime = this.now();
  }

  /** Deleting a folder deletes what is in it. */
  private remove(id: string): void {
    this.files.delete(id);
    for (const file of [...this.files.values()]) if (file.parents.includes(id)) this.remove(file.id);
  }
}

// ── bodies ────────────────────────────────────────────────────────────────────

function joined(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

async function bodyBytes(body: BodyInit | null | undefined): Promise<Uint8Array> {
  if (!body) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body.slice();
  if (typeof body === "string") return new TextEncoder().encode(body);
  return new Uint8Array(await new Response(body).arrayBuffer());
}

/** Byte-level search — the payload part is arbitrary binary, so string round-trips are unsafe. */
function indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
  outer: for (let i = from; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

async function parseMultipart(
  headers: Headers,
  init: RequestInit,
): Promise<{ metadata: Record<string, unknown>; data: Uint8Array }> {
  const boundary = /boundary=(.+)$/.exec(headers.get("content-type") ?? "")?.[1];
  if (!boundary) throw new Error("no multipart boundary");

  const bytes = await bodyBytes(init.body);
  const encoder = new TextEncoder();
  const delimiter = encoder.encode(`--${boundary}`);
  const headerEnd = encoder.encode("\r\n\r\n");

  // Part 1: JSON metadata. Part 2: the binary payload. Locate both by delimiter offsets.
  const metaStart = indexOfBytes(bytes, headerEnd, indexOfBytes(bytes, delimiter)) + 4;
  const second = indexOfBytes(bytes, delimiter, metaStart);
  const metadataJson = new TextDecoder().decode(bytes.subarray(metaStart, second - 2));
  const metadata = JSON.parse(metadataJson.trim() || "{}") as Record<string, unknown>;

  const dataStart = indexOfBytes(bytes, headerEnd, second) + 4;
  // From the end: the payload may contain anything, but nothing follows the closing delimiter.
  const closing = encoder.encode(`\r\n--${boundary}--`);
  return { metadata, data: bytes.slice(dataStart, bytes.length - closing.length) };
}
