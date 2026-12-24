/**
 * Vaults whose recovery phrase was shown in this browser and never confirmed.
 *
 * A tab can end while the 24 words are on the screen. The vault then has a phrase that nobody knows, and looks exactly
 * like one whose owner is safe. So it is noted here from the moment the words exist until somebody has typed some of
 * them back, and the open vault says so. Only vault ids, which anybody with the vault folder can read.
 */

const KEY = "obscura.unconfirmed-phrases.v1";

function read(): string[] {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

export const isPhraseUnconfirmed = (vaultId: string): boolean => read().includes(vaultId);

export function notePhrase(vaultId: string, state: "shown" | "confirmed"): void {
  const others = read().filter((id) => id !== vaultId);
  localStorage.setItem(KEY, JSON.stringify(state === "shown" ? [...others, vaultId] : others));
}
