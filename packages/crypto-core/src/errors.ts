/**
 * Error types.
 *
 * Deliberately coarse: an attacker probing a vault must not learn *why* an unlock failed beyond
 * "it failed". `UnlockError` is thrown identically for a wrong password, a corrupted wrap, and a
 * wrap belonging to a different vault.
 *
 * Everything else is told apart, because the person in front of the screen has to do something
 * different for each: a locked vault, a missing folder and a taken name are not "wrong password".
 */

export class ObscuraError extends Error {
  /**
   * Stable identifier. Class names do not survive a minified bundle and errors lose their class when
   * they cross from the worker to the page, so anything that decides on an error decides on this.
   */
  readonly code: string = "error";

  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

/** Authentication failed while unwrapping a master key. Cause is intentionally not distinguished. */
export class UnlockError extends ObscuraError {
  override readonly code: string = "unlock";
  constructor(message = "unable to unlock vault with the supplied credential") {
    super(message);
  }
}

/**
 * The vault was locked before the operation finished. Nothing was stored under the wiped key, so the
 * caller must treat the file as not stored and keep it queued. Spec §2.
 */
export class LockedError extends ObscuraError {
  override readonly code: string = "locked";
  constructor(message = "The vault is locked. Nothing was stored.") {
    super(message);
  }
}

/** Ciphertext failed authentication: tampered, truncated, reordered, or from another vault. */
export class IntegrityError extends ObscuraError {
  override readonly code: string = "integrity";
}

/** Input did not conform to the OBSCURA-1 format. */
export class FormatError extends ObscuraError {
  override readonly code: string = "format";
}

/** The vault was made by a newer Obscura. Writing to it from here would damage it. Spec §4.1. */
export class NewerVersionError extends FormatError {
  override readonly code: string = "newer-version";
  constructor(message = "This vault was made by a newer version of Obscura. Update Obscura to open it.") {
    super(message);
  }
}

/** A path did not resolve inside the vault. */
export class NotFoundError extends ObscuraError {
  override readonly code: string = "not-found";
}

/** There is a vault at this location already. Creating another would destroy its keys. Spec §4.1. */
export class VaultExistsError extends ObscuraError {
  override readonly code: string = "vault-exists";
  constructor(message = "There is already a vault here. Unlock it, or choose another place for a new one.") {
    super(message);
  }
}

/** The name is in use and the caller did not ask for the file to be replaced or renamed. Spec §7.4. */
export class NameTakenError extends ObscuraError {
  override readonly code: string = "name-taken";
  constructor(name: string) {
    super(`There is already something called "${name}" here.`);
  }
}

/**
 * The storage as a whole is out of reach: the folder was moved, the drive unplugged, the permission
 * withdrawn. Never reported as "no such file", which would read as an empty vault.
 */
export class StorageUnavailableError extends ObscuraError {
  override readonly code: string = "storage-unavailable";
}

/** The storage provider no longer accepts the sign-in. Nothing is lost: sign in again and carry on. */
export class SignInRequiredError extends ObscuraError {
  override readonly code: string = "sign-in-required";
  constructor(message = "The sign-in has expired. Sign in again to carry on.") {
    super(message);
  }
}

/** There is no room left where the vault is stored. */
export class StorageFullError extends ObscuraError {
  override readonly code: string = "storage-full";
}

/**
 * True when carrying on with the next item is pointless, because the reason has nothing to do with this
 * one. A batch that ignores this marks every remaining file as failed.
 */
export function stopsTheBatch(error: unknown): boolean {
  return (
    error instanceof LockedError ||
    error instanceof StorageUnavailableError ||
    error instanceof SignInRequiredError ||
    error instanceof StorageFullError
  );
}

/**
 * True for errors that say something about the object. Anything else says that the storage did not answer,
 * and reporting that as a damaged file would be a false alarm about someone's photos.
 */
export function isAboutTheObject(error: unknown): boolean {
  if (error instanceof LockedError) return false;
  return error instanceof IntegrityError || error instanceof FormatError || error instanceof NotFoundError;
}
