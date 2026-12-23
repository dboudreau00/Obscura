/**
 * Passkeys that open a vault.
 *
 * A plain passkey proves that somebody is there and yields no secret, so it can sign in to a server but not
 * decrypt anything. The PRF extension makes it answer the same question with the same 32 bytes every time, and
 * those unwrap the vault's key. No account and no server take part in it.
 *
 * A passkey belongs to the address of the page it was made on. The same vault opened from another address, or
 * in the desktop app, does not know it.
 */

type Prf = { prf?: { enabled?: boolean; results?: { first?: ArrayBuffer } } };

export interface PasskeyAnswer {
  credentialId: string;
  prfOutput: ArrayBuffer;
}

/** A refusal in words, for what the browser says in the language of a specification. */
export class PasskeyError extends Error {}

export const canUsePasskeys = (): boolean => typeof window.PublicKeyCredential === "function";

const random = (size: number): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(size));

function fromBase64Url(value: string): Uint8Array<ArrayBuffer> {
  const binary = atob(value.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

/** The question. Different for every vault, so that one passkey answers two vaults differently. */
const question = (vaultId: string): { prf: object } => ({
  prf: { eval: { first: new TextEncoder().encode(`obscura/v1/prf/${vaultId}`) } },
});

const answerOf = (credential: PublicKeyCredential): ArrayBuffer | undefined =>
  (credential.getClientExtensionResults() as Prf).prf?.results?.first;

function explain(error: unknown): never {
  const name = error instanceof DOMException ? error.name : "";
  if (name === "NotAllowedError") throw new PasskeyError("The passkey was not confirmed. Nothing was changed.");
  if (name === "InvalidStateError") throw new PasskeyError("There is a passkey for this vault on that device already.");
  if (name === "SecurityError") throw new PasskeyError("Passkeys do not work at this address. They need https and a name instead of a number, or localhost.");
  throw error;
}

/** Ask for one of the passkeys of a vault. */
export async function askPasskey(vaultId: string, credentialIds: string[]): Promise<PasskeyAnswer> {
  const credential = (await navigator.credentials
    .get({
      publicKey: {
        challenge: random(32),
        userVerification: "required",
        allowCredentials: credentialIds.map((id) => ({ id: fromBase64Url(id), type: "public-key" as const })),
        extensions: question(vaultId),
      },
    })
    .catch(explain)) as PublicKeyCredential | null;
  if (!credential) throw new PasskeyError("The passkey was not confirmed.");
  const prfOutput = answerOf(credential);
  if (!prfOutput) throw new PasskeyError("This passkey cannot open a vault, only sign in. Use the password.");
  return { credentialId: credential.id, prfOutput };
}

/** Make a passkey for a vault. `known` are the ones it has, so that no device gets a second one. */
export async function createPasskey(vaultId: string, known: string[]): Promise<PasskeyAnswer> {
  // The vault's name stays here: this ends up in the passkey list of the system, and of whoever syncs that.
  const name = `Obscura vault ${vaultId.slice(-4)}`;
  const credential = (await navigator.credentials
    .create({
      publicKey: {
        rp: { name: "Obscura" },
        user: { id: random(32), name, displayName: name },
        challenge: random(32),
        pubKeyCredParams: [
          { type: "public-key", alg: -7 },
          { type: "public-key", alg: -257 },
        ],
        excludeCredentials: known.map((id) => ({ id: fromBase64Url(id), type: "public-key" as const })),
        authenticatorSelection: { residentKey: "required", userVerification: "required" },
        extensions: question(vaultId),
      },
    })
    .catch(explain)) as PublicKeyCredential | null;
  if (!credential) throw new PasskeyError("The passkey was not confirmed. Nothing was changed.");

  const results = credential.getClientExtensionResults() as Prf;
  const prfOutput = results.prf?.results?.first;
  if (prfOutput) return { credentialId: credential.id, prfOutput };
  // Some answer only when they are asked, not while they are being made.
  if (results.prf?.enabled) return askPasskey(vaultId, [credential.id]);
  await discardPasskey(credential.id);
  throw new PasskeyError("This device can make passkeys for signing in, but not for opening a vault. Nothing was changed.");
}

/** Tell the system that a passkey opens nothing here, so that it does not keep it. Not every browser can. */
export async function discardPasskey(credentialId: string): Promise<void> {
  const signal = (PublicKeyCredential as unknown as { signalUnknownCredential?: (what: object) => Promise<void> }).signalUnknownCredential;
  await signal?.call(PublicKeyCredential, { rpId: window.location.hostname, credentialId }).catch(() => {});
}
