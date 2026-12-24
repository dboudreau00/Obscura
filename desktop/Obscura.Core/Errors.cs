namespace Obscura.Core;

// Every message here can reach the screen, so each one says what happened and, where there is
// something to do, what to do. "Wrong password" is never used for anything else.

/// <summary>Base type for every error this library raises.</summary>
public class ObscuraException(string message, Exception? cause = null) : Exception(message, cause);

/// <summary>Ciphertext failed authentication: tampered, truncated, reordered, or from another vault.</summary>
public sealed class IntegrityException(string message) : ObscuraException(message);

/// <summary>Input did not conform to the OBSCURA-1 format.</summary>
public sealed class FormatException_(string message) : ObscuraException(message);

/// <summary>The object, folder or trash item is not there.</summary>
public sealed class NotFoundException(string message) : ObscuraException(message);

/// <summary>
/// The vault was locked before or during the operation (spec section 2).
///
/// Whoever catches this MUST treat the file as not stored and keep it queued.
/// </summary>
public sealed class VaultLockedException() : ObscuraException("The vault is locked.");

/// <summary>A vault is already here, so a new one would destroy it.</summary>
public sealed class VaultExistsException(string message) : ObscuraException(message);

/// <summary>The manifest was written by a version of the format this build does not know.</summary>
public sealed class NewerVersionException()
    : ObscuraException("A newer version of Obscura made this vault. Update Obscura to open it.");

/// <summary>The manifest is there and cannot be used. A key backup can replace it.</summary>
public sealed class DamagedManifestException(string message, Exception? cause = null) : ObscuraException(message, cause);

/// <summary>
/// The encrypted files are here and the manifest is not. What is written now could not be opened later, and
/// a new vault on top would hide the old files for good.
/// </summary>
public sealed class ManifestMissingException()
    : ObscuraException(
        $"The file that opens this vault ({VaultManifest.ManifestPath}) is missing from its folder. " +
        "Put it back, or restore it from a key backup.");

/// <summary>The name is already in use, and the caller did not ask to replace it.</summary>
public sealed class AlreadyExistsException(string message) : ObscuraException(message);

/// <summary>
/// The folder that holds the vault has gone: moved, renamed, or on a drive that was unplugged.
///
/// Deliberately not a <see cref="NotFoundException"/>. "Nothing in this folder" and "this folder is not
/// there" need opposite reactions, and the first was once shown for the second.
/// </summary>
public sealed class StorageGoneException(string root)
    : ObscuraException($"The vault folder is not there any more: {root}. Put it back or reconnect the drive, then try again.");

/// <summary>The source gave fewer or more bytes than announced. Nothing was stored.</summary>
public sealed class SourceChangedException()
    : ObscuraException("The file changed while it was being read. Nothing was stored. Try again.");

/// <summary>The current password, asked for before a change, was wrong.</summary>
public sealed class WrongPasswordException() : ObscuraException("That is not the current password.");

/// <summary>The recovery phrase, asked for before a change, belongs to another vault or was replaced.</summary>
public sealed class WrongPhraseException() : ObscuraException("These words are a valid phrase, but not the one for this vault.");
