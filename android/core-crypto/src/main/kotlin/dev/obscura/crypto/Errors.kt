package dev.obscura.crypto

// Every message here can reach the screen, so each one says what happened and, where there is something to
// do, what to do. "Wrong password" is never used for anything else.

/** Base type for every error this module raises on purpose. */
open class ObscuraException(message: String, cause: Throwable? = null) : Exception(message, cause)

/** Ciphertext failed authentication: tampered, truncated, reordered, or from another vault. */
class IntegrityException(message: String) : ObscuraException(message)

/** Input did not conform to the OBSCURA-1 format. */
class FormatException(message: String) : ObscuraException(message)

/** The object, folder or trash item is not there. */
class NotFoundException(message: String) : ObscuraException(message)

/** The storage did not do what it was asked. */
class StorageException(message: String, cause: Throwable? = null) : ObscuraException(message, cause)

/**
 * The vault was locked before or during the operation (spec section 2).
 *
 * Whoever catches this MUST treat the file as not stored and keep it queued.
 */
class VaultLockedException : ObscuraException("The vault is locked.")

/** A vault is already here, so a new one would destroy it. */
class VaultExistsException(message: String) : ObscuraException(message)

/** The manifest was written by a version of the format this build does not know. */
class NewerVersionException : ObscuraException("A newer version of Obscura made this vault. Update Obscura to open it.")

/** The manifest is there and cannot be used. A key backup can replace it. */
class DamagedManifestException(message: String, cause: Throwable? = null) : ObscuraException(message, cause)

/**
 * The encrypted files are here and the manifest is not. What is written now could not be opened later, and a
 * new vault on top would hide the old files for good.
 */
class ManifestMissingException : ObscuraException(
    "The file that opens this vault (${VaultManifest.MANIFEST_PATH}) is missing from its folder. " +
        "Put it back, or restore it from a key backup.",
)

/** The name is already in use, and the caller did not ask to replace it. */
class AlreadyExistsException(message: String) : ObscuraException(message)

/**
 * The folder that holds the vault has gone: moved, renamed, or on a card that was taken out.
 *
 * Deliberately not a [NotFoundException]. "Nothing in this folder" and "this folder is not there" need
 * opposite reactions, and the first was once shown for the second.
 */
class StorageGoneException(root: String) : ObscuraException(
    "The vault folder is not there any more: $root. Put it back or reconnect the storage, then try again.",
)

/** The source gave fewer or more bytes than announced. Nothing was stored. */
class SourceChangedException : ObscuraException(
    "The file changed while it was being read. Nothing was stored. Try again.",
)

/** The current password, asked for before a change, was wrong. */
class WrongPasswordException : ObscuraException("That is not the current password.")

/** The recovery phrase, asked for before a change, belongs to another vault or was replaced. */
class WrongPhraseException : ObscuraException("These words are a valid phrase, but not the one for this vault.")

/** Deriving a key needs more memory than the app gets. Not a wrong password, and no retry will help here. */
class NotEnoughMemoryException(
    memoryKiB: Int,
    message: String = "This password needs ${memoryKiB / 1024} MB of memory to check, more than this device gives an app. " +
        "Use your recovery phrase, or open the vault on a computer.",
) : ObscuraException(message)
