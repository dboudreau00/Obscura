/** Key-encryption-key derivation for each unlock method. See docs/CRYPTO-SPEC.md §3.1. */

import { argon2id } from "@noble/hashes/argon2.js";
import { hkdf } from "@noble/hashes/hkdf.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { utf8 } from "./encoding.ts";
import { SUBKEY_LEN, type Argon2Params } from "./types.ts";

/** Web Crypto rejects a single getRandomValues() call larger than this. */
const MAX_RANDOM_CHUNK = 65536;

export function randomBytes(length: number): Uint8Array {
  const out = new Uint8Array(length);
  // getRandomValues() throws QuotaExceededError above 64 KiB, so fill in chunks. Every production
  // call site asks for ≤ 32 bytes, but a helper that silently breaks on large inputs is a trap.
  for (let offset = 0; offset < length; offset += MAX_RANDOM_CHUNK) {
    crypto.getRandomValues(out.subarray(offset, Math.min(offset + MAX_RANDOM_CHUNK, length)));
  }
  return out;
}

/**
 * Password → KEK.
 *
 * Argon2id is memory-hard, which is the entire point: it makes offline cracking of a stolen wrap
 * expensive in a way that a fast hash never can be.
 */
export function deriveKekFromPassword(
  password: string,
  salt: Uint8Array,
  params: Argon2Params,
): Uint8Array {
  return argon2id(utf8(password.normalize("NFKC")), salt, {
    m: params.m,
    t: params.t,
    p: params.p,
    dkLen: SUBKEY_LEN,
  });
}

/**
 * Recovery code → KEK.
 *
 * The code is already 256 bits of CSPRNG output, so there is nothing for a memory-hard KDF to
 * defend — HKDF is the correct primitive for extracting from a uniformly random secret.
 */
export function deriveKekFromRecovery(recoverySecret: Uint8Array, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, recoverySecret, salt, utf8("obscura/v1/recovery"), SUBKEY_LEN);
}

/**
 * WebAuthn PRF output → KEK.
 *
 * `prfOutput` is the 32-byte `prf.results.first` from an assertion. It never leaves the
 * authenticator except as this derived value, and it is stable for a given (credential, salt).
 */
export function deriveKekFromPrf(prfOutput: Uint8Array, salt: Uint8Array): Uint8Array {
  return hkdf(sha256, prfOutput, salt, utf8("obscura/v1/passkey"), SUBKEY_LEN);
}

/** Generic HKDF-SHA256 helper, used for subkey derivation inside the vault. */
export function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: string,
  length = SUBKEY_LEN,
): Uint8Array {
  return hkdf(sha256, ikm, salt, utf8(info), length);
}
