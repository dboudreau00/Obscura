/** Master key handling and key wrapping. See docs/CRYPTO-SPEC.md §2–§3. */

import { gcm } from "@noble/ciphers/aes.js";
import { UnlockError } from "./errors.ts";
import { concat, fromB64u, toB64u, utf8 } from "./encoding.ts";
import { deriveKekFromPassword, deriveKekFromPrf, deriveKekFromRecovery, hkdfSha256, randomBytes } from "./kdf.ts";
import {
  ARGON2_DEFAULT,
  GCM_NONCE_LEN,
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
 */
export class MasterKey {
  readonly encKey: Uint8Array;
  readonly macKey: Uint8Array;
  readonly filenameKey: Uint8Array;
  #destroyed = false;

  private constructor(raw: Uint8Array) {
    if (raw.length !== MASTER_KEY_LEN) {
      throw new Error(`master key must be ${MASTER_KEY_LEN} bytes, got ${raw.length}`);
    }
    this.encKey = raw.slice(0, SUBKEY_LEN);
    this.macKey = raw.slice(SUBKEY_LEN, MASTER_KEY_LEN);
    this.filenameKey = hkdfSha256(this.encKey, this.macKey, "obscura/v1/filename");
  }

  static generate(): MasterKey {
    return new MasterKey(randomBytes(MASTER_KEY_LEN));
  }

  static fromRaw(raw: Uint8Array): MasterKey {
    return new MasterKey(raw);
  }

  /** The 64-byte serialised form. Only ever passed to a wrap operation or a device handoff. */
  get raw(): Uint8Array {
    this.assertLive();
    return concat(this.encKey, this.macKey);
  }

  get destroyed(): boolean {
    return this.#destroyed;
  }

  destroy(): void {
    this.encKey.fill(0);
    this.macKey.fill(0);
    this.filenameKey.fill(0);
    this.#destroyed = true;
  }

  assertLive(): void {
    if (this.#destroyed) throw new Error("master key has been destroyed — the vault is locked");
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
  const ciphertext = gcm(kek, nonce, wrapAad(vaultId, wrapId, type)).encrypt(masterKey.raw);
  return { nonce, ciphertext };
}

function openMasterKey(
  kek: Uint8Array,
  wrap: KeyWrap,
  vaultId: string,
): MasterKey {
  try {
    const raw = gcm(kek, fromB64u(wrap.nonce), wrapAad(vaultId, wrap.id, wrap.type)).decrypt(
      fromB64u(wrap.ciphertext),
    );
    return MasterKey.fromRaw(raw);
  } catch {
    // Never surface the underlying cause: wrong password, corrupt blob, and wrong vault must be
    // indistinguishable to anyone probing the vault.
    throw new UnlockError();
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
  const kek = deriveKekFromPassword(password, fromB64u(wrap.kdf.salt), wrap.kdf);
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
  const kek = deriveKekFromRecovery(recoverySecret, fromB64u(wrap.kdf.salt));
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
  const kek = deriveKekFromPrf(prfOutput, fromB64u(wrap.kdf.salt));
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
