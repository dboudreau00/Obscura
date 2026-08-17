/**
 * An in-memory fake of the Google Drive v3 API, sufficient to exercise the real backend adapter.
 *
 * This is the difference between "the Drive code compiles" and "the Drive code is correct": the
 * adapter runs its actual URL construction, query escaping, multipart bodies, resumable handshake,
 * Range headers, and revision handling against something that behaves like Drive.
 */

export interface FakeFile {
  id: string;
  name: string;
  mimeType: string;
  parents: string[];
  revisions: Array<{ id: string; data: Uint8Array }>;
  trashed: boolean;
}

export class FakeDrive {
  readonly files = new Map<string, FakeFile>();
  private counter = 0;
  private readonly sessions = new Map<string, { fileId: string | null; metadata: Record<string, unknown> }>();

  /** Set to make every subsequent request fail with this status; used for error-path tests. */
  failWithStatus: number | null = null;
  requestCount = 0;

  private nextId(prefix = "file"): string {
    return `${prefix}_${++this.counter}`;
  }

  private json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  /** Minimal parser for the subset of Drive query syntax the adapter emits. */
  private matchQuery(query: string, file: FakeFile): boolean {
    if (file.trashed && query.includes("trashed=false")) return false;

    const parentMatch = /'([^']+)' in parents/.exec(query);
    if (parentMatch && !file.parents.includes(parentMatch[1] as string)) return false;

    const nameMatch = /name='((?:[^'\\]|\\.)*)'/.exec(query);
    if (nameMatch) {
      const wanted = (nameMatch[1] as string).replace(/\\'/g, "'").replace(/\\\\/g, "\\");
      if (file.name !== wanted) return false;
    }

    const mimeMatch = /mimeType='([^']+)'/.exec(query);
    if (mimeMatch && file.mimeType !== mimeMatch[1]) return false;

    return true;
  }

  readonly fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    this.requestCount++;
    if (this.failWithStatus) return new Response("injected failure", { status: this.failWithStatus });

    const parsed = new URL(url);
    const method = (init.method ?? "GET").toUpperCase();
    const path = parsed.pathname;

    // ── Resumable session upload ──────────────────────────────────────────
    if (path.startsWith("/upload/session/")) {
      const sessionId = path.slice("/upload/session/".length);
      const session = this.sessions.get(sessionId);
      if (!session) return new Response("no session", { status: 404 });
      const data = new Uint8Array(await this.bodyBytes(init.body));

      if (session.fileId) {
        const file = this.files.get(session.fileId);
        if (!file) return new Response("gone", { status: 404 });
        file.revisions.push({ id: this.nextId("rev"), data });
        return this.json({ id: file.id, name: file.name, size: String(data.length) });
      }
      const created = this.createFile(session.metadata, data);
      return this.json({ id: created.id, name: created.name, size: String(data.length) });
    }

    // ── Upload endpoints ──────────────────────────────────────────────────
    if (path.startsWith("/upload/drive/v3/files")) {
      const uploadType = parsed.searchParams.get("uploadType");
      const idInPath = path.replace("/upload/drive/v3/files", "").replace(/^\//, "");

      if (uploadType === "resumable") {
        const sessionId = this.nextId("sess");
        const metadata = JSON.parse((init.body as string) || "{}") as Record<string, unknown>;
        this.sessions.set(sessionId, { fileId: idInPath || null, metadata });
        return new Response(null, {
          status: 200,
          headers: { location: `https://www.googleapis.com/upload/session/${sessionId}` },
        });
      }

      if (uploadType === "media" && method === "PATCH") {
        const file = this.files.get(idInPath);
        if (!file) return new Response("not found", { status: 404 });
        file.revisions.push({
          id: this.nextId("rev"),
          data: new Uint8Array(await this.bodyBytes(init.body)),
        });
        return this.json({ id: file.id, size: String(this.head(file).length) });
      }

      if (uploadType === "multipart") {
        const { metadata, data } = await this.parseMultipart(init);
        const created = this.createFile(metadata, data);
        return this.json({ id: created.id, name: created.name, size: String(data.length) });
      }
    }

    // ── Revisions ─────────────────────────────────────────────────────────
    const revisionMatch = /^\/drive\/v3\/files\/([^/]+)\/revisions(?:\/([^/]+))?$/.exec(path);
    if (revisionMatch) {
      const file = this.files.get(revisionMatch[1] as string);
      if (!file) return new Response("not found", { status: 404 });

      if (method === "GET") {
        return this.json({ revisions: file.revisions.map((revision) => ({ id: revision.id })) });
      }
      if (method === "DELETE") {
        const revisionId = revisionMatch[2] as string;
        const index = file.revisions.findIndex((revision) => revision.id === revisionId);
        if (index < 0) return new Response("not found", { status: 404 });
        // Drive refuses to delete the current content, and so does the fake.
        if (index === file.revisions.length - 1) return new Response("cannot delete head", { status: 400 });
        file.revisions.splice(index, 1);
        return new Response(null, { status: 204 });
      }
    }

    // ── Files ─────────────────────────────────────────────────────────────
    const fileMatch = /^\/drive\/v3\/files\/([^/]+)$/.exec(path);
    if (fileMatch) {
      const file = this.files.get(fileMatch[1] as string);
      if (!file) return new Response("not found", { status: 404 });

      if (method === "DELETE") {
        this.files.delete(file.id);
        return new Response(null, { status: 204 });
      }
      if (parsed.searchParams.get("alt") === "media") {
        const data = this.head(file);
        const rangeHeader = new Headers(init.headers).get("range");
        if (rangeHeader) {
          const [, start, end] = /bytes=(\d+)-(\d+)/.exec(rangeHeader) ?? [];
          const slice = data.slice(Number(start), Number(end) + 1);
          return new Response(slice, { status: 206 });
        }
        return new Response(data, { status: 200 });
      }
      return this.json({ id: file.id, name: file.name, size: String(this.head(file).length) });
    }

    if (path === "/drive/v3/files") {
      if (method === "POST") {
        const metadata = JSON.parse((init.body as string) || "{}") as Record<string, unknown>;
        const created = this.createFile(metadata, new Uint8Array(0));
        return this.json({ id: created.id, name: created.name, mimeType: created.mimeType });
      }
      const query = parsed.searchParams.get("q") ?? "";
      const matches = [...this.files.values()].filter((file) => this.matchQuery(query, file));
      return this.json({
        files: matches.map((file) => ({
          id: file.id,
          name: file.name,
          mimeType: file.mimeType,
          size: String(this.head(file).length),
        })),
      });
    }

    return new Response(`unhandled: ${method} ${path}`, { status: 501 });
  };

  private head(file: FakeFile): Uint8Array {
    return file.revisions[file.revisions.length - 1]?.data ?? new Uint8Array(0);
  }

  private createFile(metadata: Record<string, unknown>, data: Uint8Array): FakeFile {
    const file: FakeFile = {
      id: this.nextId(),
      name: String(metadata.name ?? "unnamed"),
      mimeType: String(metadata.mimeType ?? "application/octet-stream"),
      parents: (metadata.parents as string[] | undefined) ?? [],
      revisions: [{ id: this.nextId("rev"), data }],
      trashed: false,
    };
    this.files.set(file.id, file);
    return file;
  }

  private async bodyBytes(body: BodyInit | null | undefined): Promise<ArrayBuffer> {
    if (!body) return new ArrayBuffer(0);
    if (body instanceof Uint8Array) return body.slice().buffer;
    if (typeof body === "string") return new TextEncoder().encode(body).buffer;
    return new Response(body as BodyInit).arrayBuffer();
  }

  /** Byte-level search — the payload part is arbitrary binary, so string round-trips are unsafe. */
  private static indexOfBytes(haystack: Uint8Array, needle: Uint8Array, from = 0): number {
    outer: for (let i = from; i <= haystack.length - needle.length; i++) {
      for (let j = 0; j < needle.length; j++) {
        if (haystack[i + j] !== needle[j]) continue outer;
      }
      return i;
    }
    return -1;
  }

  private async parseMultipart(init: RequestInit): Promise<{
    metadata: Record<string, unknown>;
    data: Uint8Array;
  }> {
    const contentType = new Headers(init.headers).get("content-type") ?? "";
    const boundary = /boundary=(.+)$/.exec(contentType)?.[1];
    if (!boundary) throw new Error("no multipart boundary");

    const bytes = new Uint8Array(await this.bodyBytes(init.body));
    const encoder = new TextEncoder();
    const delimiter = encoder.encode(`--${boundary}`);
    const headerEnd = encoder.encode("\r\n\r\n");

    // Part 1: JSON metadata. Part 2: the binary payload. Locate both by delimiter offsets.
    const firstDelimiter = FakeDrive.indexOfBytes(bytes, delimiter);
    const metaBodyStart = FakeDrive.indexOfBytes(bytes, headerEnd, firstDelimiter) + 4;
    const secondDelimiter = FakeDrive.indexOfBytes(bytes, delimiter, metaBodyStart);

    const metadataJson = new TextDecoder().decode(
      bytes.subarray(metaBodyStart, Math.max(metaBodyStart, secondDelimiter - 2)),
    );
    const metadata = JSON.parse(metadataJson.trim() || "{}") as Record<string, unknown>;

    const dataStart = FakeDrive.indexOfBytes(bytes, headerEnd, secondDelimiter) + 4;
    const closingDelimiter = FakeDrive.indexOfBytes(bytes, delimiter, dataStart);
    const dataEnd = closingDelimiter < 0 ? bytes.length : closingDelimiter - 2; // drop the trailing CRLF

    return { metadata, data: bytes.slice(dataStart, Math.max(dataStart, dataEnd)) };
  }
}
