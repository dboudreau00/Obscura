/**
 * What this server accepts as a wrapped key.
 *
 * It cannot tell whether a wrap opens anything, and it must not be able to. It can tell a wrap from something
 * that is not one: this used to store whatever it was given, and a client with a bug could have uploaded a
 * bare master key without anybody noticing. Only new writes are checked. What is stored already stays.
 */

import { HttpError } from "./http.ts";

export interface StoredWrap {
  id: string;
  [field: string]: unknown;
}

/** JSON of one wrap. A real one is under half a kilobyte. */
const MAX_WRAP_BYTES = 4096;

function bytesIn(value: unknown): number | null {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  return Buffer.from(value, "base64url").length;
}

/** The shape from docs/CRYPTO-SPEC.md §3.3. Fields and types this version does not know are left alone. */
export function checkWrap(value: unknown): StoredWrap {
  const refuse = (reason: string): never => {
    throw new HttpError(400, `That is not a wrapped key: ${reason}.`);
  };
  if (typeof value !== "object" || value === null || Array.isArray(value)) return refuse("it is not an object");
  const wrap = value as Record<string, unknown>;
  if (JSON.stringify(wrap).length > MAX_WRAP_BYTES) return refuse("it is too large");
  if (typeof wrap.id !== "string" || !/^[\w-]{1,128}$/.test(wrap.id)) return refuse("it has no usable id");
  if (typeof wrap.type !== "string" || wrap.type.length === 0) return refuse("it has no type");
  const kdf = wrap.kdf as { alg?: unknown } | null | undefined;
  if (typeof kdf !== "object" || kdf === null || typeof kdf.alg !== "string") {
    return refuse("it does not say how its key is derived");
  }
  if (bytesIn(wrap.nonce) !== 12) return refuse("its nonce is not 12 bytes");
  if (bytesIn(wrap.ciphertext) !== 80) return refuse("its ciphertext is not 80 bytes");
  return wrap as StoredWrap;
}
