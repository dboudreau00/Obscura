/**
 * The copy of a vault's wrapped keys in an account.
 *
 * It is made when somebody asks for it, and from then on it follows the vault. A copy that stays behind is worse
 * than none: it goes on opening with the password that was changed, and with the passkey that was removed.
 */

import { messageOf } from "./actions.ts";
import { api, isSignedIn } from "./api.ts";
import type { OpenPlace } from "./vaultClient.ts";

const KEY = "obscura.copies.v1";

/** Vaults of which this browser knows that some account has a copy, also while nobody is signed in. */
function known(): Set<string> {
  try {
    return new Set(JSON.parse(localStorage.getItem(KEY) ?? "[]") as string[]);
  } catch {
    return new Set();
  }
}

export function rememberCopy(vaultId: string, exists: boolean): void {
  const all = known();
  if (exists) all.add(vaultId);
  else all.delete(vaultId);
  localStorage.setItem(KEY, JSON.stringify([...all]));
}

export async function saveCopy(place: OpenPlace, vaultId: string): Promise<void> {
  await api.saveCopy(vaultId, (await place.call("wraps", {})).keyWraps);
  rememberCopy(vaultId, true);
}

/** Bring the copy up to date, if there is one. Answers what somebody has to be told, or null. */
export async function followKeys(place: OpenPlace, vaultId: string, exists = known().has(vaultId)): Promise<string | null> {
  if (!exists) return null;
  if (!isSignedIn()) return "Your account still has the keys from before. Sign in under Account to bring the copy up to date.";
  try {
    await saveCopy(place, vaultId);
    return null;
  } catch (error) {
    return `The copy in your account may still have the keys from before. Open Account to try again. ${messageOf(error)}`;
  }
}
