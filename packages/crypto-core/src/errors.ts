/**
 * Error types.
 *
 * Deliberately coarse: an attacker probing a vault must not learn *why* an unlock failed beyond
 * "it failed". `UnlockError` is thrown identically for a wrong password, a corrupted wrap, and a
 * wrap belonging to a different vault.
 */

export class ObscuraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Authentication failed while unwrapping a master key. Cause is intentionally not distinguished. */
export class UnlockError extends ObscuraError {
  constructor(message = "unable to unlock vault with the supplied credential") {
    super(message);
  }
}

/** Ciphertext failed authentication: tampered, truncated, reordered, or from another vault. */
export class IntegrityError extends ObscuraError {}

/** Input did not conform to the OBSCURA-1 format. */
export class FormatError extends ObscuraError {}

/** A path did not resolve inside the vault. */
export class NotFoundError extends ObscuraError {}
