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

const RP_NAME = "Obscura";
const RP_ID = process.env.OBSCURA_RP_ID ?? "localhost";
const ORIGIN = process.env.OBSCURA_ORIGIN ?? "http://localhost:5173";

export async function beginPasskeyRegistration(db: Database, user: UserRow) {
  const existing = db.listCredentials(user.id);

  const options = await generateRegistrationOptions({
    rpName: RP_NAME,
    rpID: RP_ID,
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
  userId: string,
  params: { challengeId: string; response: never; label?: string; prfCapable?: boolean },
) {
  const pending = db.takeChallenge(params.challengeId, "webauthn-register");
  if (!pending || pending.userId !== userId) throw new Error("registration challenge expired");

  const verification = await verifyRegistrationResponse({
    response: params.response,
    expectedChallenge: pending.challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    requireUserVerification: true,
  });

  if (!verification.verified || !verification.registrationInfo) {
    throw new Error("passkey registration failed verification");
  }

  const { credential } = verification.registrationInfo;
  db.saveCredential({
    id: credential.id,
    userId,
    publicKey: credential.publicKey,
    counter: credential.counter,
    transports: credential.transports,
    label: params.label,
    prfCapable: params.prfCapable,
  });

  return { verified: true, credentialId: credential.id, prfCapable: Boolean(params.prfCapable) };
}

export async function beginPasskeyLogin(db: Database) {
  const options = await generateAuthenticationOptions({
    rpID: RP_ID,
    userVerification: "required",
    // No allowCredentials: discoverable credentials let the user pick without typing an identifier,
    // and it avoids leaking which accounts exist.
  });
  const challengeId = db.putChallenge("webauthn-login", options.challenge, null);
  return { challengeId, options };
}

export async function finishPasskeyLogin(
  db: Database,
  params: { challengeId: string; response: never },
): Promise<{ userId: string; credentialId: string }> {
  const pending = db.takeChallenge(params.challengeId, "webauthn-login");
  if (!pending) throw new Error("login challenge expired");

  const credentialId = (params.response as unknown as { id: string }).id;
  const stored = db.getCredential(credentialId);
  if (!stored) throw new Error("unknown credential");

  const verification = await verifyAuthenticationResponse({
    response: params.response,
    expectedChallenge: pending.challenge,
    expectedOrigin: ORIGIN,
    expectedRPID: RP_ID,
    requireUserVerification: true,
    credential: {
      id: stored.id,
      // Copy into a fresh ArrayBuffer-backed view: SQLite hands back Uint8Array<ArrayBufferLike>,
      // which the library's type will not accept. Public keys are ~77 bytes, so the copy is free.
      publicKey: new Uint8Array(stored.public_key),
      counter: stored.counter,
    },
  });

  if (!verification.verified) throw new Error("passkey assertion failed verification");

  // A counter that fails to advance can indicate a cloned authenticator. Not all authenticators
  // implement counters (many passkeys report 0), so only enforce when the stored value is non-zero.
  const { newCounter } = verification.authenticationInfo;
  if (stored.counter > 0 && newCounter <= stored.counter) {
    throw new Error("authenticator counter did not advance — possible cloned credential");
  }
  db.updateCredentialCounter(stored.id, newCounter);

  return { userId: stored.user_id, credentialId: stored.id };
}
