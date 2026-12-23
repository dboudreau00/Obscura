/**
 * Sealing for the one secret this server has to be able to read: the TOTP secret of an account.
 *
 * Checking a six-digit code takes the secret itself, so it cannot be hashed like everything else here. With
 * `OBSCURA_SECRET_KEY` set it is stored encrypted under a key that is not in the database, and a stolen
 * backup no longer makes valid codes. Without one it is stored as it is, the way every version before 0.6 did.
 */

import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";

/** First byte of a sealed secret. A plain one is exactly 20 bytes, a sealed one 49, so they never mix. */
const SEALED = 1;
const NONCE_LEN = 12;
const TAG_LEN = 16;

export class SecretBox {
  readonly #key: Buffer | null;

  constructor(secretKey: string | null) {
    this.#key = secretKey ? createHash("sha256").update(`obscura/server/secret-key|${secretKey}`).digest() : null;
  }

  get canSeal(): boolean {
    return this.#key !== null;
  }

  static isSealed(stored: Uint8Array): boolean {
    return stored[0] === SEALED && stored.length === 1 + NONCE_LEN + 20 + TAG_LEN;
  }

  /** `owner` is bound in, so that a sealed secret cannot be moved to another account. */
  seal(secret: Uint8Array, owner: string): Uint8Array {
    if (!this.#key) return secret;
    const nonce = randomBytes(NONCE_LEN);
    const cipher = createCipheriv("aes-256-gcm", this.#key, nonce).setAAD(Buffer.from(owner));
    return Buffer.concat([Buffer.from([SEALED]), nonce, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
  }

  open(stored: Uint8Array, owner: string): Buffer {
    if (!SecretBox.isSealed(stored)) return Buffer.from(stored);
    if (!this.#key) throw new Error("the two-factor secrets are sealed and OBSCURA_SECRET_KEY is not set");
    const nonce = stored.subarray(1, 1 + NONCE_LEN);
    const decipher = createDecipheriv("aes-256-gcm", this.#key, nonce, { authTagLength: TAG_LEN })
      .setAAD(Buffer.from(owner))
      .setAuthTag(stored.subarray(stored.length - TAG_LEN));
    return Buffer.concat([decipher.update(stored.subarray(1 + NONCE_LEN, stored.length - TAG_LEN)), decipher.final()]);
  }
}
