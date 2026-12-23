/** What one visitor, one lock or one full disk can do to everybody else: nothing. */

import assert from "node:assert/strict";
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, beforeEach, describe, it } from "node:test";

import { PASSWORD, spawnServer, startServer, stopProcesses } from "./helpers.ts";

const dir = mkdtempSync(join(tmpdir(), "obscura-robust-"));
mkdirSync(join(dir, "web", "assets"), { recursive: true });
writeFileSync(join(dir, "web", "index.html"), "<!doctype html><title>Obscura</title>");
writeFileSync(join(dir, "web", "assets", "big.js"), Buffer.alloc(8_000_000, "x"));

// Every file the server opens for a download, so that a test can see whether it was closed again.
const opened: fs.ReadStream[] = [];
const createReadStream = fs.createReadStream;
fs.createReadStream = ((...args: Parameters<typeof createReadStream>) => {
  const stream = createReadStream(...args);
  opened.push(stream);
  return stream;
}) as typeof createReadStream;
syncBuiltinESMExports();

const DB = join(dir, "db.sqlite");
const { base, call, db, makeUser, sweep } = await startServer({ OBSCURA_DB: DB, OBSCURA_STATIC_DIR: join(dir, "web") });
after(async () => {
  await stopProcesses();
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
beforeEach(() => db.resetRateLimits());

/** Send bytes as they are, and read whatever comes back. */
function send(port: number, bytes: string, options: { stopAfter?: number } = {}): Promise<string> {
  return new Promise((resolve) => {
    const socket = connect(port, "127.0.0.1", () => socket.write(bytes));
    let answer = "";
    const done = () => {
      socket.destroy();
      resolve(answer);
    };
    socket.on("data", (data) => {
      answer += data.toString("latin1");
      if (options.stopAfter !== undefined && answer.length >= options.stopAfter) done();
    });
    socket.on("close", done);
    socket.on("error", done);
    socket.setTimeout(3000, done);
  });
}

describe("a request that makes no sense", () => {
  it("is answered, and the server is still there for the next one", async () => {
    const { port, exited, base } = await spawnServer({ OBSCURA_STATIC_DIR: join(dir, "web") });
    let ended = false;
    void exited.then(() => (ended = true));
    const requests = [
      ...["//", "///", "//:x", "//[", "http://", "http://[", "x://[", "http://%/", "*", "/%zz", "/v1/vaults/%zz/keywraps", "/%00", "\\", "//a:b@[", "/?//["].map(
        (target) => `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`,
      ),
      ...["a b", "[", "a:99999999", "%", "", "<", "^", "|"].map((host) => `GET /v1/health HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`),
      "HEAD // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
      "POST // HTTP/1.1\r\nHost: x\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
      "OPTIONS * HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n",
      "GET /v1/health HTTP/1.0\r\n\r\n",
      "POST /v1/auth/login HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\nZZZ\r\n",
    ];
    for (const request of requests) {
      const answer = await send(port, request);
      assert.match(answer, /^HTTP\/1\.1 [234]\d\d /, `${JSON.stringify(request.slice(0, 60))} → ${JSON.stringify(answer.slice(0, 60))}`);
      assert.equal(ended, false, request.split("\r\n")[0]);
    }
    await send(port, "POST /v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{", { stopAfter: 0 });
    assert.equal((await fetch(`${base}/v1/health`)).status, 200);
    assert.equal(ended, false);
  });

  it("does not turn a download that nobody waits for into an open file", async () => {
    const port = Number(new URL(base).port);
    opened.length = 0;
    for (let i = 0; i < 20; i++) {
      await send(port, "GET /assets/big.js HTTP/1.1\r\nHost: x\r\n\r\n", { stopAfter: 100 });
    }
    assert.equal(opened.length, 20);
    for (let i = 0; i < 100 && opened.some((stream) => !stream.closed); i++) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(opened.filter((stream) => !stream.closed).length, 0, "files left open");
    assert.equal((await (await fetch(`${base}/assets/big.js`)).text()).length, 8_000_000);
  });

  it("survives a file that disappears between being found and being sent", async () => {
    const replaced = fs.createReadStream;
    fs.createReadStream = ((path: string) => replaced(`${path}.gone`)) as typeof fs.createReadStream;
    syncBuiltinESMExports();
    try {
      await fetch(`${base}/assets/big.js`).then((response) => response.text()).catch(() => {});
    } finally {
      fs.createReadStream = replaced;
      syncBuiltinESMExports();
    }
    assert.equal((await fetch(`${base}/v1/health`)).status, 200);
  });
});

describe("a database that somebody else has locked", () => {
  it("means 'try again', not a fault, and does not end the process at the next sweep", async () => {
    const { token } = await makeUser("locked@example.com");
    const other = new DatabaseSync(DB);
    other.exec("BEGIN IMMEDIATE");
    try {
      const from = performance.now();
      const login = await call("POST", "/v1/auth/login", { body: { email: "locked@example.com", password: PASSWORD } });
      assert.equal(login.status, 503);
      assert.match(login.json.error, /busy/);
      assert.equal(login.headers.get("retry-after"), "2");
      assert.ok(performance.now() - from < 2500, "one statement must not hold up everybody for long");
      assert.equal((await call("GET", "/v1/ready")).status, 503);
      assert.equal((await call("GET", "/v1/health")).status, 200);
      assert.doesNotThrow(sweep);
      assert.equal((await call("GET", "/v1/account", { token })).status, 200, "reading goes on");
    } finally {
      other.exec("ROLLBACK");
      other.close();
    }
    assert.equal((await call("GET", "/v1/ready")).status, 200);
    assert.equal((await call("POST", "/v1/auth/login", { body: { email: "locked@example.com", password: PASSWORD } })).status, 200);
  });

  it("waits for a lock that is gone in a moment", async () => {
    const other = await spawnLocker(300);
    const from = performance.now();
    assert.equal((await call("GET", "/v1/ready")).status, 200);
    assert.ok(performance.now() - from > 50, "there was nothing to wait for, so this proved nothing");
    await other;
  });
});

/** Another process that holds the write lock for a while. Resolves once it has it. */
async function spawnLocker(ms: number): Promise<Promise<unknown>> {
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, [
    "--input-type=module",
    "-e",
    `import { DatabaseSync } from "node:sqlite"; const db = new DatabaseSync(process.argv[1]); db.exec("BEGIN IMMEDIATE"); console.log("locked"); setTimeout(() => { db.exec("ROLLBACK"); db.close(); }, ${ms});`,
    DB,
  ]);
  const ended = new Promise((resolve) => child.on("close", resolve));
  await new Promise((resolve) => child.stdout.once("data", resolve));
  return [ended] as never;
}

describe("a full disk", () => {
  it("is noticed by the readiness check and named in the answer", async () => {
    const { token } = await makeUser("full@example.com");
    const { page_count } = db.db.prepare("PRAGMA page_count").get() as { page_count: number };
    db.db.exec(`PRAGMA max_page_count = ${page_count}`);
    try {
      const answers = new Set<number>();
      for (let i = 0; i < 40; i++) answers.add((await call("POST", "/v1/devices", { token, body: { name: "x".repeat(200) } })).status);
      assert.ok(answers.has(507), [...answers].join());
      const failed = await call("POST", "/v1/devices", { token, body: { name: "x".repeat(200) } });
      assert.match(failed.json.error, /disk is full/);
    } finally {
      db.db.exec("PRAGMA max_page_count = 1000000");
    }
    assert.equal((await call("POST", "/v1/devices", { token, body: { name: "phone" } })).status, 200);
  });
});

describe("shutting down", { skip: process.platform === "win32" ? "Windows ends a process without telling it" : false }, () => {
  it("is quick and clean, also with an upload that has stalled", async () => {
    const { child, port, exited, output } = await spawnServer({});
    const stalled = connect(port, "127.0.0.1", () => stalled.write("POST /v1/auth/login HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\n{"));
    stalled.on("error", () => {});
    await new Promise((resolve) => setTimeout(resolve, 200));
    const from = performance.now();
    child.kill("SIGTERM");
    assert.equal(await exited, 0, output());
    assert.ok(performance.now() - from < 8000, "Docker kills after ten seconds");
    assert.match(output(), /shutdown complete/);
  });

  it("lets a running request finish", async () => {
    const { base, child, exited } = await spawnServer({ OBSCURA_DB: join(dir, "shutdown.sqlite") });
    const answer = fetch(`${base}/v1/auth/register`, { method: "POST", body: JSON.stringify({ email: "last@example.com", password: PASSWORD }) });
    await new Promise((resolve) => setTimeout(resolve, 15));
    child.kill("SIGTERM");
    assert.equal((await answer).status, 200);
    assert.equal(await exited, 0);
  });
});
