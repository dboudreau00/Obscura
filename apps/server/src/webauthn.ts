/**
 * WebAuthn / passkeys.
 *
 * Two distinct jobs, and conflating them is the classic mistake:
 *
 *  1. **Account login.** A passkey assertion proves the user is present and verified. That is what
 *     these endpoints do, and it is phishing-resistant, so it satisfies MFA on its own.
 *  2. **Vault unlock.** That needs the **PRF extension**, which yields a stable 32-byte secret from
 *     the authenticator. The PRF output must NEVER be sent here — the client derives a KEK from it
 *     locally and uploads only the resulting opaque wrap. `prf_capable` is recorded merely so the
 *     UI knows whether to offer passkey unlock at all.
 *
 * See docs/AUTH.md §1.3.
 */

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";

import type { Database, UserRow } from "./db.ts";
import { HttpError } from "./http.ts";
import { log } from "./observability.ts";

const RP_NAME = "Obscura";

/** Who the passkeys are for. All addresses of the console share one relying party. */
export interface RelyingParty {
  rpId: string;
  origins: string[];
}

/**
 * Refuse a passkey, whatever is wrong with it.
 *
 * 400 and not 401: a client that gets a 401 takes its session for expired, renews it and asks again. The
 * reason goes to the log only. It helps the person who runs the server, and nobody who is guessing.
 */
function refuse(reason: unknown): HttpError {
  log("info", "passkey refused", { reason: reason instanceof Error ? reason.message : String(reason) });
  return new HttpError(400, "That passkey was not accepted.");
}

export async function beginPasskeyRegistration(db: Database, party: RelyingParty, user: UserRow) {
  const existing = db.listCredentials(user.id);

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: party.rpId,
    userName: user.email,
    userID: new TextEncoder().encode(user.id),
    attestationType: "none",
    // Prevents silently registering the same authenticator twice.
    excludeCredentials: existing.map((credential) => ({ id: credential.id })),
    authenticatorSelection: {
      residentKey: "preferred",
      userVerification: "required",
    },
    extensions: {
      // Asking for PRF at registration is what makes passkey *unlock* possible later. Not every
      // authenticator supports it; the client feature-detects and falls back to login-only.
      prf: {},
    } as never,
  });

  const challengeId = db.putChallenge("webauthn-register", options.challenge, user.id);
  return { challengeId, options };
}

export async function finishPasskeyRegistration(
  db: Database,
  party: RelyingParty,
  userId: string,
  params: { challengeId: string; response: never; label?: string; prfCapable?: boolean },
) {
  const pending = db.takeChallenge(params.challengeId, "webauthn-register");
  if (!pending || pending.userId !== userId) throw refuse("registration challenge expired");

  const verification = await verifyRegistrationResponse({
    response: params.response,
    expectedChallenge: pending.challenge,
    expectedOrigin: party.origins,
    expectedRPID: party.rpId,
    requireUserVerification: true,
  }).catch((error: unknown) => {
    throw refuse(error);
  });

  if (!verification.verified || !verification.registrationInfo) throw refuse("registration failed verification");

  const { credential } = verification.registrationInfo;
  const saved = db.saveCredential({
    id: credential.id,
    userId,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: credential.transports,
    label: params.label,
    prfCapable: params.prfCapable,
  });
  if (!saved) throw new HttpError(409, "This passkey is registered already.");

  return { verified: true, credentialId: credential.id, prfCapable: Boolean(params.prfCapable) };
}

export async function beginPasskeyLogin(db: Database, party: RelyingParty) {
  const options = await generateAuthenticationOptions({
    rpID: party.rpId,
    userVerification: "required",
    // No allowCredentials: discoverable credentials let the user pick without typing an identifier,
    // and it avoids leaking which accounts exist.
  });
  const challengeId = db.putChallenge("webauthn-login", options.challenge, null);
  return { challengeId, options };
}

export async function finishPasskeyLogin(
  db: Database,
  party: RelyingParty,
  params: { challengeId: string; response: never },
): Promise<{ userId: string; credentialId: string }> {
  const pending = db.takeChallenge(params.challengeId, "webauthn-login");
  if (!pending) throw refuse("login challenge expired");

  const credentialId = (params.response as { id?: unknown } | undefined)?.id;
  const stored = typeof credentialId === "string" ? db.getCredential(credentialId) : undefined;
  if (!stored) throw refuse("unknown credential");

  const verification = await verifyAuthenticationResponse({
    response: params.response,
    expectedChallenge: pending.challenge,
    expectedOrigin: party.origins,
    expectedRPID: party.rpId,
    requireUserVerification: true,
    credential: {
      id: stored.id,
      // Copy into a fresh ArrayBuffer-backed view: SQLite hands back Uint8Array<ArrayBufferLike>,
      // which the library's type will not accept. Public keys are ~77 bytes, so the copy is free.
      publicKey: new Uint8Array(stored.public_key),
      counter: stored.counter,
    },
  }).catch((error: unknown) => {
    throw refuse(error);
  });

  if (!verification.verified) throw refuse("assertion failed verification");

  // A counter that fails to advance can indicate a cloned authenticator. Not all authenticators
  // implement counters (many passkeys report 0), so only enforce when the stored value is non-zero.
  const { newCounter } = verification.authenticationInfo;
  if (stored.counter > 0 && newCounter <= stored.counter) {
    throw refuse("the authenticator's counter did not advance, which can mean a cloned one");
  }
  db.updateCredentialCounter(stored.id, newCounter);

  return { userId: stored.user_id, credentialId: stored.id };
}
