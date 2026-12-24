/**
 * Key-wrap management: change the password, enrol a second unlock method, revoke a lost device.
 *
 * These are pure functions over a manifest plus an unlocked master key. Nothing here touches
 * storage — the caller persists the returned manifest — which keeps the dangerous part (deciding
 * *which* wraps a vault ends up with) separable and testable.
 *
 * ## What changing a password does and does not do
 *
 * A password change re-wraps the **same** master key under a new KEK. It does not re-encrypt any
 * file, and it cannot: the master key is what every filename and every chunk is derived from, so
 * changing it would mean rewriting the entire vault.
 *
 * The consequence is worth stating plainly, because it is the thing users get wrong: **if someone
 * already copied your old manifest, your old password still opens it.** Revoking a wrap removes it
 * from the manifest going forward; it does not reach back and un-copy what an attacker already has.
 * Cryptomator, Proton Drive, and every other vault of this shape behave the same way. The honest
 * remedy for a genuinely compromised password is a new vault and a full re-upload, and the UI
 * should say so rather than implying the change was retroactive.
 */

import { UnlockError, ObscuraError } from "./errors.ts";
import {
  MasterKey,
  createDeviceWrap,
  createPasskeyWrap,
  createPasswordWrap,
  createRecoveryWrap,
  unlockWithPassword,
  unlockWithRecovery,
} from "./masterkey.ts";
import type { Argon2Params, KeyWrap, VaultManifest, WrapType } from "./types.ts";

/** A wrap as shown to a user. Never includes the wrapped key material. */
export interface KeyWrapSummary {
  id: string;
  type: WrapType;
  label: string;
  createdAt: string;
  /** Present for passkey wraps, so the UI can say which authenticator this is. */
  credentialId?: string;
}

export function summariseWraps(manifest: VaultManifest): KeyWrapSummary[] {
  return manifest.keyWraps.map((wrap) => ({
    id: wrap.id,
    type: wrap.type,
    label: wrap.label,
    createdAt: wrap.createdAt,
    ...("credentialId" in wrap.kdf && wrap.kdf.credentialId
      ? { credentialId: wrap.kdf.credentialId }
      : {}),
  }));
}

function withWraps(manifest: VaultManifest, keyWraps: KeyWrap[]): VaultManifest {
  return { ...manifest, keyWraps };
}

/**
 * Replace the password wrap.
 *
 * Verifies the current password first rather than trusting an already-unlocked handle. The vault
 * may have been unlocked by a passkey or a recovery code an hour ago; letting that session set a
 * new password without proving knowledge of the old one turns a stolen unlocked device into a
 * permanent account takeover.
 */
export function changePassword(
  manifest: VaultManifest,
  currentPassword: string,
  newPassword: string,
  options: { params?: Argon2Params; label?: string } = {},
): VaultManifest {
  const existing = manifest.keyWraps.find((wrap) => wrap.type === "password");
  if (!existing) throw new ObscuraError("This vault has no password to change.");

  // Throws UnlockError on a wrong current password.
  const masterKey = unlockWithPassword(existing, manifest.vaultId, currentPassword);
  try {
    const replacement = createPasswordWrap(masterKey, manifest.vaultId, newPassword, {
      params: options.params,
      label: options.label ?? existing.label,
    });
    return withWraps(manifest, [
      replacement,
      ...manifest.keyWraps.filter((wrap) => wrap.id !== existing.id),
    ]);
  } finally {
    masterKey.destroy();
  }
}

/**
 * Replace a password that was forgotten, with the recovery phrase as the proof instead.
 *
 * Whoever has forgotten the password unlocks with the phrase, and then needs a way back to a password. The
 * phrase is as good a proof as the old password, because either of them opens the vault by itself. An unlocked
 * session is not, for the reason given at {@link changePassword}.
 */
export function resetPassword(
  manifest: VaultManifest,
  recoverySecret: Uint8Array,
  newPassword: string,
  options: { params?: Argon2Params; label?: string } = {},
): VaultManifest {
  const recovery = manifest.keyWraps.find((wrap) => wrap.type === "recovery");
  if (!recovery) throw new ObscuraError("This vault has no recovery phrase.");

  // Throws UnlockError on the phrase of another vault.
  const masterKey = unlockWithRecovery(recovery, manifest.vaultId, recoverySecret);
  try {
    return withWraps(manifest, [
      createPasswordWrap(masterKey, manifest.vaultId, newPassword, options),
      ...manifest.keyWraps.filter((wrap) => wrap.type !== "password"),
    ]);
  } finally {
    masterKey.destroy();
  }
}

/** Add a password wrap to a vault that has none (e.g. one created passkey-only). */
export function addPasswordWrap(
  manifest: VaultManifest,
  masterKey: MasterKey,
  password: string,
  options: { params?: Argon2Params; label?: string } = {},
): VaultManifest {
  if (manifest.keyWraps.some((wrap) => wrap.type === "password")) {
    throw new ObscuraError("This vault already has a password. Change it instead of adding one.");
  }
  return withWraps(manifest, [
    ...manifest.keyWraps,
    createPasswordWrap(masterKey, manifest.vaultId, password, options),
  ]);
}

export function addPasskeyWrap(
  manifest: VaultManifest,
  masterKey: MasterKey,
  prfOutput: Uint8Array,
  credentialId: string,
  label = "Passkey",
): VaultManifest {
  return withWraps(manifest, [
    ...manifest.keyWraps,
    createPasskeyWrap(masterKey, manifest.vaultId, prfOutput, credentialId, label),
  ]);
}

export function addDeviceWrap(
  manifest: VaultManifest,
  masterKey: MasterKey,
  kek: Uint8Array,
  keyAlias: string,
  label = "This device",
): VaultManifest {
  return withWraps(manifest, [
    ...manifest.keyWraps,
    createDeviceWrap(masterKey, manifest.vaultId, kek, keyAlias, label),
  ]);
}

/**
 * Issue a fresh recovery code, replacing any existing one.
 *
 * The returned secret is shown once and never recoverable. Replacing rather than appending is
 * deliberate: two live recovery codes means two chances for the wrong person to have one, and users
 * who "regenerate" overwhelmingly mean "invalidate the old one".
 */
export function rotateRecoveryCode(
  manifest: VaultManifest,
  masterKey: MasterKey,
): { manifest: VaultManifest; recoverySecret: Uint8Array } {
  const { wrap, recoverySecret } = createRecoveryWrap(masterKey, manifest.vaultId);
  return {
    manifest: withWraps(manifest, [
      ...manifest.keyWraps.filter((existing) => existing.type !== "recovery"),
      wrap,
    ]),
    recoverySecret,
  };
}

/**
 * Remove a wrap — revoking a lost phone, or a passkey on an authenticator you no longer have.
 *
 * Two refusals, both of which exist because the alternative is silent, permanent data loss:
 *  - never remove the last wrap, which would lock the vault forever;
 *  - never remove the last wrap that a *human* can use. A vault whose only remaining wrap is a
 *    device key stored in one phone's Keystore is one broken screen away from gone, and the person
 *    clicking "revoke" is not thinking about that.
 */
export function removeWrap(manifest: VaultManifest, wrapId: string): VaultManifest {
  const target = manifest.keyWraps.find((wrap) => wrap.id === wrapId);
  if (!target) throw new ObscuraError("That way of unlocking is not in this vault any more.");

  const remaining = manifest.keyWraps.filter((wrap) => wrap.id !== wrapId);
  if (remaining.length === 0) {
    throw new ObscuraError(
      "This is the only way into this vault. Add another way to unlock it first.",
    );
  }
  // A passkey counts as a human credential: it is portable, backed up by the platform, and not
  // tied to one handset the way a Keystore-bound device key is. Only an all-device set is refused.
  if (remaining.every((wrap) => wrap.type === "device")) {
    throw new ObscuraError(
      "That would leave this vault reachable only from device keys. A device key lives in one phone's " +
        "secure hardware, and losing that phone would lose the vault. Set a password, a passkey or a " +
        "recovery phrase first.",
    );
  }
  return withWraps(manifest, remaining);
}

/**
 * Prove a password opens this vault without keeping the key.
 *
 * For step-up confirmation before a destructive action. Returns a boolean rather than throwing so
 * callers do not have to distinguish failure modes they should not distinguish anyway.
 */
export function verifyPassword(manifest: VaultManifest, password: string): boolean {
  const wrap = manifest.keyWraps.find((existing) => existing.type === "password");
  if (!wrap) return false;
  try {
    unlockWithPassword(wrap, manifest.vaultId, password).destroy();
    return true;
  } catch (error) {
    if (error instanceof UnlockError) return false;
    throw error;
  }
}
