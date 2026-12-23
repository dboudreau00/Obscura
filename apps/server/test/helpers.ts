/**
 * A server in this process, and what the tests need to talk to it.
 *
 * Settings are read when the server is imported, so there is one server per test file. A file that needs
 * others sets them before it calls {@link startServer}.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import type { AddressInfo } from "node:net";
import { after } from "node:test";

import { isoCBOR } from "@simplewebauthn/server/helpers";

import { fromBase32, totp } from "../src/totp.ts";

export const PASSWORD = "account-password-1";
export const ORIGIN = "http://localhost:5173";

type Json = Record<string, any>;
export interface Answer {
  status: number;
  json: Json;
  headers: Headers;
}
export interface CallOptions {
  body?: unknown;
  token?: string;
  headers?: Record<string, string>;
}

export async function startServer(env: Record<string, string> = {}) {
  Object.assign(process.env, { OBSCURA_NO_LISTEN: "1", OBSCURA_DB: ":memory:", OBSCURA_LOG_SILENT: "1", ...env });
  const { server, db, config, sweep } = await import("../src/index.ts");
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  after(() => {
    server.close();
    server.closeAllConnections();
  });
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  async function call(method: string, path: string, options: CallOptions = {}): Promise<Answer> {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: {
        "content-type": "application/json",
        ...(options.token ? { authorization: `Bearer ${options.token}` } : {}),
        ...options.headers,
      },
      body: options.body === undefined ? undefined : JSON.stringify(options.body),
    });
    const text = await response.text();
    return { status: response.status, json: text ? JSON.parse(text) : {}, headers: response.headers };
  }

  async function register(email: string, password = PASSWORD): Promise<string> {
    const answer = await call("POST", "/v1/auth/register", { body: { email, password } });
    assert.equal(answer.status, 200, answer.json.error);
    return answer.json.userId as string;
  }

  /** The tokens of a new session. */
  async function signIn(email: string, password = PASSWORD): Promise<{ accessToken: string; refreshToken: string; mfaRequired: boolean }> {
    const answer = await call("POST", "/v1/auth/login", { body: { email, password } });
    assert.equal(answer.status, 200, answer.json.error);
    return answer.json as never;
  }

  /** Registers an account and signs in. Without two-factor a session counts as fully verified. */
  async function makeUser(email: string) {
    const userId = await register(email);
    const { accessToken, refreshToken } = await signIn(email);
    return { userId, email, token: accessToken, refreshToken };
  }

  /** Turns two-factor on for a session that may do so. */
  async function enableTotp(token: string): Promise<{ secret: Buffer; backupCodes: string[] }> {
    const enroll = await call("POST", "/v1/auth/totp/enroll", { token });
    assert.equal(enroll.status, 200, enroll.json.error);
    const secret = fromBase32(enroll.json.secretBase32 as string);
    const confirm = await call("POST", "/v1/auth/totp/confirm", {
      token,
      body: { challengeId: enroll.json.challengeId, code: totp(secret) },
    });
    assert.equal(confirm.status, 200, confirm.json.error);
    return { secret, backupCodes: confirm.json.backupCodes as string[] };
  }

  return { server, db, config, sweep, base, call, register, signIn, makeUser, enableTotp };
}

/** Run a script of this package to its end. */
export async function runScript(args: string[], env: Record<string, string>): Promise<{ code: number | null; output: string }> {
  const started = launch(args, env);
  return { code: await started.exited, output: started.output() };
}

/** The server in a process of its own, for what happens to the process. `port` is null when it did not start. */
export async function spawnServer(env: Record<string, string>) {
  const started = launch(["src/index.ts"], { OBSCURA_NO_LISTEN: "", OBSCURA_LOG_SILENT: "", PORT: "0", ...env });
  const port = await new Promise<number | null>((resolve) => {
    void started.exited.then(() => resolve(null));
    started.child.stdout.on("data", () => {
      const line = /is listening on port (\d+)/.exec(started.output());
      if (line) resolve(Number(line[1]));
    });
  });
  return { ...started, port: port as number, base: `http://127.0.0.1:${port}` };
}

function launch(args: string[], env: Record<string, string>) {
  const child = spawn(process.execPath, args, { cwd: new URL("..", import.meta.url), env: { ...process.env, ...env } });
  let output = "";
  child.stdout.on("data", (data) => (output += data));
  child.stderr.on("data", (data) => (output += data));
  const exited = new Promise<number | null>((resolve) => child.on("close", resolve));
  running.push({ kill: () => child.kill("SIGKILL"), exited });
  return { child, exited, output: () => output };
}

const running: Array<{ kill: () => void; exited: Promise<unknown> }> = [];

/** End every process that was started here. For an `after` hook, before files they have open are removed. */
export async function stopProcesses(): Promise<void> {
  running.forEach((process) => process.kill());
  await Promise.all(running.map((process) => process.exited));
}

/**
 * The code after the one that enrolment has used up. The server takes one step of drift, and no code twice.
 */
export const nextCode = (secret: Buffer): string => totp(secret, Date.now() + 30_000);

/** A wrap of the right shape that opens nothing. */
export function sampleWrap(id = "wrp_1", more: object = {}) {
  return {
    id,
    type: "password",
    label: "Password",
    kdf: { alg: "argon2id", m: 65536, t: 3, p: 1, salt: randomBytes(32).toString("base64url") },
    nonce: randomBytes(12).toString("base64url"),
    ciphertext: randomBytes(80).toString("base64url"),
    createdAt: "2026-12-01T10:00:00.000Z",
    ...more,
  };
}

const sha256 = (data: Uint8Array | string): Buffer => createHash("sha256").update(data).digest();
const base64url = (data: Uint8Array): string => Buffer.from(data).toString("base64url");

/** A security key in software: ES256, no attestation, always "verifies the user" unless told otherwise. */
export class Authenticator {
  readonly id: Buffer;
  counter: number;
  readonly #key = generateKeyPairSync("ec", { namedCurve: "P-256" });

  constructor(id: Buffer = randomBytes(32), counter = 0) {
    this.id = id;
    this.counter = counter;
  }

  #data(rpId: string, flags: number, extra: Uint8Array = new Uint8Array()): Buffer {
    const counter = Buffer.alloc(4);
    counter.writeUInt32BE(this.counter);
    return Buffer.concat([sha256(rpId), Buffer.from([flags]), counter, extra]);
  }

  create(options: Json, origin = ORIGIN) {
    const jwk = this.#key.publicKey.export({ format: "jwk" });
    const publicKey = isoCBOR.encode(
      new Map<number, number | Uint8Array>([
        [1, 2],
        [3, -7],
        [-1, 1],
        [-2, new Uint8Array(Buffer.from(jwk.x as string, "base64url"))],
        [-3, new Uint8Array(Buffer.from(jwk.y as string, "base64url"))],
      ]) as never,
    );
    const length = Buffer.alloc(2);
    length.writeUInt16BE(this.id.length);
    const authData = this.#data(options.rp.id, 0x45, Buffer.concat([Buffer.alloc(16), length, this.id, publicKey]));
    const attestation = isoCBOR.encode(
      new Map<string, unknown>([["fmt", "none"], ["attStmt", new Map()], ["authData", new Uint8Array(authData)]]) as never,
    );
    return this.#answer({
      clientDataJSON: this.#clientData("webauthn.create", options.challenge, origin),
      attestationObject: base64url(attestation),
      transports: ["internal"],
    });
  }

  get(options: Json, origin = ORIGIN, flags = 0x05) {
    this.counter++;
    const authData = this.#data(options.rpId, flags);
    const clientData = this.#clientData("webauthn.get", options.challenge, origin);
    const signed = Buffer.concat([authData, sha256(Buffer.from(clientData, "base64url"))]);
    return this.#answer({
      clientDataJSON: clientData,
      authenticatorData: base64url(authData),
      signature: base64url(sign("sha256", signed, this.#key.privateKey)),
    });
  }

  #clientData(type: string, challenge: string, origin: string): string {
    return base64url(Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false })));
  }

  #answer(response: object) {
    return { id: base64url(this.id), rawId: base64url(this.id), type: "public-key", clientExtensionResults: {}, response };
  }
}
