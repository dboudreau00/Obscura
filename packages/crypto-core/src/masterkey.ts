/** Master key handling and key wrapping. See docs/CRYPTO-SPEC.md §2–§3. */

import { gcm } from "@noble/ciphers/aes.js";
import { FormatError, LockedError, UnlockError } from "./errors.ts";
import { concat, fromB64u, toB64u, utf8 } from "./encoding.ts";
import { deriveKekFromPassword, deriveKekFromPrf, deriveKekFromRecovery, hkdfSha256, randomBytes } from "./kdf.ts";
import {
  ARGON2_DEFAULT,
  GCM_NONCE_LEN,
  GCM_TAG_LEN,
  MASTER_KEY_LEN,
  SUBKEY_LEN,
  type Argon2Params,
  type KeyWrap,
  type WrapType,
} from "./types.ts";

/**
 * An unlocked vault's root secret.
 *
 * Hold this for as short a time as possible and call {@link destroy} on lock. `destroy` is a
 * best-effort measure — JS gives no guarantee the bytes are not still resident in a GC'd copy —
 * but it removes the obvious window.
 *
 * The keys are behind accessors because **a zeroed key still encrypts**. As plain fields, an upload that
 * outlived the lock stored its file under 32 zero bytes: readable by the storage provider, missing from
 * the vault, and reported as a success. Every accessor now fails once the key is destroyed. Spec §2.
 */
export class MasterKey {
  readonly #encKey: Uint8Array;
  readonly #macKey: Uint8Array;
  readonly #filenameKey: Uint8Array;
  #destroyed = false;

  private constructor(raw: Uint8Array) {
    if (raw.length !== MASTER_KEY_LEN) {
      throw new Error(`master key must be ${MASTER_KEY_LEN} bytes, got ${raw.length}`);
    }
    this.#encKey = raw.slice(0, SUBKEY_LEN);
    this.#macKey = raw.slice(SUBKEY_LEN, MASTER_KEY_LEN);
    this.#filenameKey = hkdfSha256(this.#encKey, this.#macKey, "obscura/v1/filename");
  }

  get encKey(): Uint8Array {
    this.assertLive();
    return this.#encKey;
  }

  get macKey(): Uint8Array {
    this.assertLive();
    return this.#macKey;
  }

  get filenameKey(): Uint8Array {
    this.assertLive();
    return this.#filenameKey;
  }

  static generate(): MasterKey {
    return new MasterKey(randomBytes(MASTER_KEY_LEN));
  }

  static fromRaw(raw: Uint8Array): MasterKey {
    return new MasterKey(raw);
  }

  /** The 64-byte serialised form, as a copy the caller has to zero. Only ever passed to a wrap operation. */
  get raw(): Uint8Array {
    this.assertLive();
    return concat(this.#encKey, this.#macKey);
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  destroy(): void {
    // The flag goes first: nothing may read a key that is on its way to being zeros.
    this.#destroyed = true;
    this.#encKey.fill(0);
    this.#macKey.fill(0);
    this.#filenameKey.fill(0);
  }

  /** Throws {@link LockedError} once destroyed. Writers call this last, right before storing. */
  assertLive(): void {
    if (this.#destroyed) throw new LockedError();
  }
}

function wrapAad(vaultId: string, wrapId: string, type: WrapType): Uint8Array {
  return utf8(`obscura/v1/wrap|${vaultId}|${wrapId}|${type}`);
}

function newWrapId(): string {
  return `wrp_${toB64u(randomBytes(12))}`;
}

function sealMasterKey(
  masterKey: MasterKey,
  kek: Uint8Array,
  vaultId: string,
  wrapId: string,
  type: WrapType,
): { nonce: Uint8Array; ciphertext: Uint8Array } {
  const nonce = randomBytes(GCM_NONCE_LEN);
  const raw = masterKey.raw;
  try {
    return { nonce, ciphertext: gcm(kek, nonce, wrapAad(vaultId, wrapId, type)).encrypt(raw) };
  } finally {
    raw.fill(0);
  }
}

/**
 * Decode one base64url field of a wrap.
 *
 * A field that is not what the format says it is means a damaged vault file. That is visible to anyone who
 * can read the file, so naming it gives nothing away, and calling it a wrong password would send someone
 * looking for a mistake they did not make.
 */
function wrapField(wrap: KeyWrap, field: string, value: string, lengthOk: (length: number) => boolean): Uint8Array {
  try {
    const bytes = fromB64u(value);
    if (lengthOk(bytes.length)) return bytes;
  } catch {
    // Not base64url. Same answer as the wrong length.
  }
  throw new FormatError(`the vault file is damaged: "${wrap.label ?? wrap.type}" has an unusable ${field}`);
}

/** Argon2 needs 8 bytes of salt at the very least. This format writes 32. */
function saltOf(wrap: KeyWrap): Uint8Array {
  return wrapField(wrap, "salt", wrap.kdf.salt, (length) => length >= 8);
}

function openMasterKey(
  kek: Uint8Array,
  wrap: KeyWrap,
  vaultId: string,
): MasterKey {
  const nonce = wrapField(wrap, "nonce", wrap.nonce, (length) => length === GCM_NONCE_LEN);
  const sealed = wrapField(wrap, "key", wrap.ciphertext, (length) => length === MASTER_KEY_LEN + GCM_TAG_LEN);
  let raw: Uint8Array;
  try {
    raw = gcm(kek, nonce, wrapAad(vaultId, wrap.id, wrap.type)).decrypt(sealed);
  } catch {
    // Never surface the underlying cause: wrong password, corrupt blob, and wrong vault must be
    // indistinguishable to anyone probing the vault.
    throw new UnlockError();
  }
  try {
    return MasterKey.fromRaw(raw);
  } finally {
    raw.fill(0);
  }
}

export interface PasswordWrapOptions {
  label?: string;
  params?: Argon2Params;
}

export function createPasswordWrap(
  masterKey: MasterKey,
  vaultId: string,
  password: string,
  options: PasswordWrapOptions = {},
): KeyWrap {
  const params = options.params ?? ARGON2_DEFAULT;
  const salt = randomBytes(32);
  const wrapId = newWrapId();
  const kek = deriveKekFromPassword(password, salt, params);
  const { nonce, ciphertext } = sealMasterKey(masterKey, kek, vaultId, wrapId, "password");
  kek.fill(0);
  return {
    id: wrapId,
    type: "password",
    label: options.label ?? "Password",
    kdf: { alg: "argon2id", m: params.m, t: params.t, p: params.p, salt: toB64u(salt) },
    nonce: toB64u(nonce),
    ciphertext: toB64u(ciphertext),
    createdAt: new Date().toISOString(),
  };
}

export function unlockWithPassword(wrap: KeyWrap, vaultId: string, password: string): MasterKey {
  if (wrap.kdf.alg !== "argon2id") throw new UnlockError();
  const kek = deriveKekFromPassword(password, saltOf(wrap), wrap.kdf);
  try {
    return openMasterKey(kek, wrap, vaultId);
  } finally {
    kek.fill(0);
  }
}

/** Generates a 256-bit recovery secret and its wrap. The caller must show the code exactly once. */
export function createRecoveryWrap(
  masterKey: MasterKey,
  vaultId: string,
): { wrap: KeyWrap; recoverySecret: Uint8Array } {
  const recoverySecret = randomBytes(32);
  const salt = randomBytes(32);
  const wrapId = newWrapId();
  const kek = deriveKekFromRecovery(recoverySecret, salt);
  const { nonce, ciphertext } = sealMasterKey(masterKey, kek, vaultId, wrapId, "recovery");
  kek.fill(0);
  return {
    wrap: {
      id: wrapId,
      type: "recovery",
      label: "Recovery code",
      kdf: { alg: "hkdf-sha256", salt: toB64u(salt) },
      nonce: toB64u(nonce),
      ciphertext: toB64u(ciphertext),
      createdAt: new Date().toISOString(),
    },
    recoverySecret,
  };
}

export function unlockWithRecovery(
  wrap: KeyWrap,
  vaultId: string,
  recoverySecret: Uint8Array,
): MasterKey {
  if (wrap.kdf.alg !== "hkdf-sha256") throw new UnlockError();
  const kek = deriveKekFromRecovery(recoverySecret, saltOf(wrap));
  try {
    return openMasterKey(kek, wrap, vaultId);
  } finally {
    kek.fill(0);
  }
}

/**
 * Wrap the master key under a WebAuthn PRF output.
 *
 * `credentialId` is stored so the client knows which credential to challenge; it is not a secret.
 */
export function createPasskeyWrap(
  masterKey: MasterKey,
  vaultId: string,
  prfOutput: Uint8Array,
  credentialId: string,
  label = "Passkey",
): KeyWrap {
  const salt = randomBytes(32);
  const wrapId = newWrapId();
  const kek = deriveKekFromPrf(prfOutput, salt);
  const { nonce, ciphertext } = sealMasterKey(masterKey, kek, vaultId, wrapId, "passkey");
  kek.fill(0);
  return {
    id: wrapId,
    type: "passkey",
    label,
    kdf: { alg: "hkdf-sha256", salt: toB64u(salt), credentialId },
    nonce: toB64u(nonce),
    ciphertext: toB64u(ciphertext),
    createdAt: new Date().toISOString(),
  };
}

export function unlockWithPasskey(
  wrap: KeyWrap,
  vaultId: string,
  prfOutput: Uint8Array,
): MasterKey {
  if (wrap.kdf.alg !== "hkdf-sha256") throw new UnlockError();
  const kek = deriveKekFromPrf(prfOutput, saltOf(wrap));
  try {
    return openMasterKey(kek, wrap, vaultId);
  } finally {
    kek.fill(0);
  }
}

/**
 * Wrap under a raw 32-byte KEK held elsewhere — on Android, a non-exportable Keystore/StrongBox key.
 * The KEK never enters this module's control; it is supplied by the platform for each operation.
 */
export function createDeviceWrap(
  masterKey: MasterKey,
  vaultId: string,
  kek: Uint8Array,
  keyAlias: string,
  label = "This device",
): KeyWrap {
  if (kek.length !== SUBKEY_LEN) throw new Error("device KEK must be 32 bytes");
  const wrapId = newWrapId();
  const { nonce, ciphertext } = sealMasterKey(masterKey, kek, vaultId, wrapId, "device");
  return {
    id: wrapId,
    type: "device",
    label,
    kdf: { alg: "raw", salt: toB64u(new Uint8Array(0)), keyAlias },
    nonce: toB64u(nonce),
    ciphertext: toB64u(ciphertext),
    createdAt: new Date().toISOString(),
  };
}

export function unlockWithDeviceKey(wrap: KeyWrap, vaultId: string, kek: Uint8Array): MasterKey {
  return openMasterKey(kek, wrap, vaultId);
}
