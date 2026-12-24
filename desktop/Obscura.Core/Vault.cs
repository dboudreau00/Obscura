using System.Diagnostics;
using System.Globalization;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;

namespace Obscura.Core;

/// <summary>What a write does when the name is already used (spec section 7.4).</summary>
public enum IfExists
{
    /// <summary>Store nothing and say so. The default, because the file already there may be the only copy.</summary>
    Fail,

    /// <summary>Replace it. Only when the user chose to, or for the vault's own state files.</summary>
    Replace,

    /// <summary>Keep both: the new one gets the next free name.</summary>
    Rename,
}

/// <summary>What a storage folder holds, found out without a password.</summary>
public enum VaultState
{
    /// <summary>No vault here. The only state in which one may be created.</summary>
    None,
    Ready,

    /// <summary>The manifest is there and unusable. A key backup can replace it.</summary>
    Damaged,

    /// <summary>A newer Obscura made it.</summary>
    Newer,

    /// <summary>Encrypted files without the manifest that opens them.</summary>
    ManifestMissing,
}

public sealed record VaultStatus(VaultState State, VaultManifest? Manifest, ObscuraException? Problem);

/// <summary>What became of a password that only opened the vault in its old form (spec section 4.2).</summary>
public enum PasswordFix
{
    NotNeeded,

    /// <summary>The wrap was replaced, and the password now works in every client.</summary>
    Done,

    /// <summary>The manifest could not be written. The vault is open, and the next unlock tries again.</summary>
    Failed,
}

/// <summary>
/// The vault: paths, directories, and files on top of a storage backend.
///
/// This layer is where a third implementation is most likely to diverge invisibly. The primitives
/// have vectors and fail loudly; a directory-marker or listing-order mistake produces a vault the
/// desktop writes and the phone cannot list, which is only discovered by someone who has already
/// trusted it with their files.
///
/// Safe to use from several threads. Two things need it: names are chosen and folders are made under a lock,
/// or two writers settle on the same name and one file replaces the other.
/// </summary>
public sealed partial class Vault
{
    /// <summary>Vault bookkeeping, not shown among the user's files.</summary>
    public const string InternalFolder = ".obscura";

    private const string RootDirId = "";

    private readonly ObscuraCrypto.MasterKey _masterKey;
    private readonly Lock _manifestGate = new();
    private readonly Lock _folderGate = new();
    private readonly Dictionary<string, int> _claims = new(StringComparer.Ordinal);
    private volatile VaultManifest _manifest;

    /// <summary>The manifest as of the last read or change in this session.</summary>
    public VaultManifest Manifest => _manifest;

    public IStorageBackend Backend { get; }
    public string VaultId { get; }
    public int ChunkSize { get; }
    public bool IsLocked => _masterKey.Destroyed;
    public PasswordFix PasswordFix { get; private set; }

    private Vault(VaultManifest manifest, ObscuraCrypto.MasterKey masterKey, IStorageBackend backend)
    {
        _manifest = manifest;
        _masterKey = masterKey;
        Backend = backend;
        VaultId = manifest.VaultId;
        ChunkSize = manifest.ChunkSize;
    }

    /// <summary>One entry of a folder. The size is null when the stored object is too short or too long to be whole.</summary>
    public sealed record Entry(
        string Name, string StoredName, bool IsDirectory, long? Size = null, DateTimeOffset? Modified = null);

    /// <summary>
    /// A folder's entries, and the stored names of what is in it and cannot be read. Sync tools leave
    /// conflict copies such as <c>name (1).obs</c>, which are not names this vault ever wrote.
    /// </summary>
    public sealed record Listing(IReadOnlyList<Entry> Entries, IReadOnlyList<string> Unreadable);

    public sealed record CreateResult(Vault Vault, VaultManifest Manifest, byte[] RecoverySecret);

    // ── opening ──────────────────────────────────────────────────────────────

    public static VaultManifest ReadManifest(IStorageBackend backend) =>
        VaultManifest.Parse(Enc.FromUtf8(backend.Get(VaultManifest.ManifestPath)));

    /// <summary>
    /// Look at a storage folder and say what is in it.
    ///
    /// Only <see cref="VaultState.None"/> may lead to "create a vault". A manifest that is damaged, newer or
    /// missing from between its own files each needs something else, and all four used to look the same.
    /// </summary>
    public static VaultStatus Inspect(IStorageBackend backend)
    {
        try
        {
            return new VaultStatus(VaultState.Ready, ReadManifest(backend), null);
        }
        catch (NotFoundException)
        {
            return HoldsObjects(backend)
                ? new VaultStatus(VaultState.ManifestMissing, null, new ManifestMissingException())
                : new VaultStatus(VaultState.None, null, null);
        }
        catch (NewerVersionException error)
        {
            return new VaultStatus(VaultState.Newer, null, error);
        }
        catch (DamagedManifestException error)
        {
            return new VaultStatus(VaultState.Damaged, null, error);
        }
    }

    [GeneratedRegex("^d/[A-Z2-7]{2}/[A-Z2-7]{30}/")]
    private static partial Regex ObjectLocation();

    private static bool HoldsObjects(IStorageBackend backend) =>
        backend.List("d/").Any(path => ObjectLocation().IsMatch(path));

    public static Vault Attach(VaultManifest manifest, ObscuraCrypto.MasterKey masterKey, IStorageBackend backend) =>
        new(manifest, masterKey, backend);

    /// <summary>
    /// Create a vault and write its manifest.
    ///
    /// Refuses where a manifest exists, and where encrypted files lie without one. The manifest holds the only
    /// wrapped copies of the key, so replacing it destroys the vault that was there.
    ///
    /// A password wrap and a recovery wrap are always created. The specification requires both,
    /// because a vault with a single unlock path is one forgotten password away from total loss.
    /// </summary>
    public static CreateResult Create(IStorageBackend backend, string password, Argon2Profile? profile = null)
    {
        const string occupied = "There is already a vault here. Unlock it, or choose another folder.";
        if (backend.Stat(VaultManifest.ManifestPath) is not null) throw new VaultExistsException(occupied);
        if (HoldsObjects(backend)) throw new ManifestMissingException();

        var vaultId = "vlt_" + Enc.ToB64U(ObscuraCrypto.RandomBytes(12));
        var masterKey = ObscuraCrypto.MasterKey.Generate();
        var recoverySecret = ObscuraCrypto.RandomBytes(32);

        var manifestJson = new JsonObject
        {
            ["format"] = VaultManifest.FormatName,
            ["version"] = VaultManifest.FormatVersion,
            ["vaultId"] = vaultId,
            ["createdAt"] = Timestamp(DateTimeOffset.UtcNow),
            ["content"] = new JsonObject { ["chunkSize"] = ObscuraCrypto.DefaultChunkSize },
            ["keyWraps"] = new JsonArray(
                PasswordWrap(masterKey, vaultId, "Password", password, profile ?? Argon2Profile.Default),
                RecoveryWrap(masterKey, vaultId, recoverySecret)),
        };

        // Serialised, then parsed back before use. Writing a manifest this implementation cannot
        // itself read is exactly the failure that would only show up on the next launch.
        var text = manifestJson.ToJsonString(Indented);
        var manifest = VaultManifest.Parse(text);

        try
        {
            using var source = new MemoryStream(Enc.Utf8(text), writable: false);
            backend.Put(VaultManifest.ManifestPath, source, source.Length, replace: false);
        }
        catch (AlreadyExistsException)
        {
            throw new VaultExistsException(occupied);
        }
        var vault = new Vault(manifest, masterKey, backend);
        try
        {
            vault.EnsureDirectory(RootDirId);
        }
        catch
        {
            // A full disk, say. Left behind, this manifest would be a vault whose recovery phrase nobody ever saw,
            // and it holds nothing yet.
            backend.Delete(VaultManifest.ManifestPath);
            throw;
        }
        return new CreateResult(vault, manifest, recoverySecret);
    }

    /// <summary>
    /// Unlock with a password.
    ///
    /// Returns null when it does not open the vault, without saying whether the password or the wrap was at
    /// fault: an attacker probing a vault must learn only "it failed". A wrap that is visibly damaged is an
    /// error of its own, because sending someone off to remember a password that was right helps nobody.
    /// </summary>
    public static Vault? UnlockWithPassword(IStorageBackend backend, VaultManifest manifest, string password)
    {
        if (OpenWithPassword(manifest, password) is not var (masterKey, wrapId, unnormalised)) return null;
        var vault = new Vault(manifest, masterKey, backend);
        if (unnormalised) vault.NormalisePasswordWrap(wrapId, password);
        return vault;
    }

    public static Vault? UnlockWithPassword(IStorageBackend backend, string password) =>
        UnlockWithPassword(backend, ReadManifest(backend), password);

    /// <summary>
    /// Unlock with the 32-byte recovery secret: the bytes a phrase or short code decodes to.
    ///
    /// The caller owns <paramref name="recoverySecret"/> and should zero it afterwards.
    /// </summary>
    public static Vault? UnlockWithRecovery(IStorageBackend backend, VaultManifest manifest, byte[] recoverySecret) =>
        OpenWithRecovery(manifest, recoverySecret) is { } masterKey ? new Vault(manifest, masterKey, backend) : null;

    /// <summary>
    /// Put the manifest from a key backup back, and open the vault with it. Null when the password is wrong,
    /// and then nothing was written.
    ///
    /// The vault is opened in memory first, and has to fit the encrypted files that are here. So a restore never
    /// leaves behind a manifest that its owner cannot open, or one that belongs to other files.
    /// </summary>
    public static Vault? RestoreWithPassword(IStorageBackend backend, string manifestJson, string password)
    {
        var manifest = CheckRestorable(backend, manifestJson);
        if (OpenWithPassword(manifest, password) is not var (masterKey, wrapId, unnormalised)) return null;
        var vault = Restore(backend, manifest, masterKey);
        if (unnormalised) vault.NormalisePasswordWrap(wrapId, password);
        return vault;
    }

    /// <summary>The same with the recovery secret. The caller owns it and should zero it afterwards.</summary>
    public static Vault? RestoreWithRecovery(IStorageBackend backend, string manifestJson, byte[] recoverySecret)
    {
        var manifest = CheckRestorable(backend, manifestJson);
        return OpenWithRecovery(manifest, recoverySecret) is { } masterKey ? Restore(backend, manifest, masterKey) : null;
    }

    private static VaultManifest CheckRestorable(IStorageBackend backend, string manifestJson)
    {
        var manifest = VaultManifest.Parse(manifestJson);
        var status = Inspect(backend);
        if (status.State == VaultState.Newer) throw status.Problem!;
        if (status.Manifest is not null && status.Manifest.VaultId != manifest.VaultId)
        {
            throw new ObscuraException("This key backup belongs to a different vault than the one in this folder. Nothing was changed.");
        }
        return manifest;
    }

    private static Vault Restore(IStorageBackend backend, VaultManifest manifest, ObscuraCrypto.MasterKey masterKey)
    {
        var vault = new Vault(manifest, masterKey, backend);
        if (backend.List(vault.FolderPrefix(RootDirId)).Count == 0)
        {
            var found = HoldsObjects(backend);
            masterKey.Destroy();
            throw new ObscuraException(found
                ? "This key backup belongs to a different vault than the files in this folder. Nothing was changed."
                : "There are no encrypted files in this folder. Choose the folder that holds them. Nothing was changed.");
        }
        backend.Put(VaultManifest.ManifestPath, Enc.Utf8(manifest.RawJson));
        return vault;
    }

    private static (ObscuraCrypto.MasterKey Key, string WrapId, bool Unnormalised)? OpenWithPassword(
        VaultManifest manifest, string password)
    {
        var wrap = manifest.WrapOfType("password")
            ?? throw new ObscuraException("This vault has no password. Use your recovery phrase.");
        AssertKnownMethod(wrap, "argon2id");
        var salt = wrap.Decode().Salt;

        ObscuraCrypto.MasterKey? Try(byte[] bytes) => OpenWrap(wrap, manifest.VaultId, ObscuraCrypto.DeriveKekFromPasswordBytes(
            bytes, salt, wrap.ArgonMemoryKiB, wrap.ArgonIterations, wrap.ArgonParallelism));

        var normalised = ObscuraCrypto.NormalizedPassword(password);
        var typed = Enc.Utf8(password);
        try
        {
            if (Try(normalised) is { } key) return (key, wrap.Id, false);
            // Desktop builds before 0.6 skipped the normalisation. For plain ASCII the two are the same bytes,
            // so this second attempt costs nothing there.
            if (!typed.AsSpan().SequenceEqual(normalised) && Try(typed) is { } oldKey) return (oldKey, wrap.Id, true);
            return null;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(normalised);
            CryptographicOperations.ZeroMemory(typed);
        }
    }

    private static ObscuraCrypto.MasterKey? OpenWithRecovery(VaultManifest manifest, byte[] recoverySecret)
    {
        var wrap = manifest.WrapOfType("recovery")
            ?? throw new ObscuraException("This vault has no recovery phrase. Use your password.");
        AssertKnownMethod(wrap, "hkdf-sha256");
        return OpenWrap(wrap, manifest.VaultId, ObscuraCrypto.DeriveKekFromRecovery(recoverySecret, wrap.Decode().Salt));
    }

    /// <summary>A key derived in a way this build does not know would only ever look like a wrong password.</summary>
    private static void AssertKnownMethod(KeyWrap wrap, string method)
    {
        if (wrap.KdfAlg != method) throw new NewerVersionException();
    }

    /// <summary>Open one wrap and zero the key it was opened with. Null when that key does not fit.</summary>
    private static ObscuraCrypto.MasterKey? OpenWrap(KeyWrap wrap, string vaultId, byte[] kek)
    {
        var (_, nonce, ciphertext) = wrap.Decode();
        try
        {
            return ObscuraCrypto.MasterKey.Take(ObscuraCrypto.OpenMasterKey(kek, nonce, ciphertext, vaultId, wrap.Id, wrap.Type));
        }
        catch (IntegrityException)
        {
            return null;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(kek);
        }
    }

    public void Lock() => _masterKey.Destroy();

    // ── key wraps ────────────────────────────────────────────────────────────

    internal static readonly JsonSerializerOptions Indented = new() { WriteIndented = true };

    /// <summary>
    /// An ISO timestamp. The culture is fixed because the default one follows the user's settings, and then
    /// the year is 2569 in Thailand and the time has dots in Finland.
    /// </summary>
    internal static string Timestamp(DateTimeOffset at) =>
        at.UtcDateTime.ToString("yyyy-MM-dd'T'HH:mm:ss.fff'Z'", CultureInfo.InvariantCulture);

    internal static JsonObject PasswordWrap(
        ObscuraCrypto.MasterKey masterKey, string vaultId, string label, string password, Argon2Profile profile)
    {
        var salt = ObscuraCrypto.RandomBytes(32);
        var kek = ObscuraCrypto.DeriveKekFromPassword(password, salt, profile.MemoryKiB, profile.Iterations, profile.Parallelism);
        return SealWrap(masterKey, vaultId, "password", label, kek, new JsonObject
        {
            ["alg"] = "argon2id",
            ["m"] = profile.MemoryKiB,
            ["t"] = profile.Iterations,
            ["p"] = profile.Parallelism,
            ["salt"] = Enc.ToB64U(salt),
        });
    }

    internal static JsonObject RecoveryWrap(ObscuraCrypto.MasterKey masterKey, string vaultId, byte[] recoverySecret)
    {
        var salt = ObscuraCrypto.RandomBytes(32);
        var kek = ObscuraCrypto.DeriveKekFromRecovery(recoverySecret, salt);
        return SealWrap(masterKey, vaultId, "recovery", "Recovery code", kek, new JsonObject
        {
            ["alg"] = "hkdf-sha256",
            ["salt"] = Enc.ToB64U(salt),
        });
    }

    private static JsonObject SealWrap(
        ObscuraCrypto.MasterKey masterKey, string vaultId, string type, string label, byte[] kek, JsonObject kdf)
    {
        var wrapId = "wrp_" + Enc.ToB64U(ObscuraCrypto.RandomBytes(12));
        var nonce = ObscuraCrypto.RandomBytes(ObscuraCrypto.GcmNonceLength);
        var raw = masterKey.Raw;
        try
        {
            return new JsonObject
            {
                ["id"] = wrapId,
                ["type"] = type,
                ["label"] = label,
                ["kdf"] = kdf,
                ["nonce"] = Enc.ToB64U(nonce),
                ["ciphertext"] = Enc.ToB64U(ObscuraCrypto.SealMasterKey(kek, nonce, raw, vaultId, wrapId, type)),
                ["createdAt"] = Timestamp(DateTimeOffset.UtcNow),
            };
        }
        finally
        {
            CryptographicOperations.ZeroMemory(raw);
            CryptographicOperations.ZeroMemory(kek);
        }
    }

    /// <summary>
    /// Change the manifest: read it as stored now, apply <paramref name="change"/>, write it, and use the
    /// result for the rest of the session (spec section 4.1).
    ///
    /// Never from a copy read at unlock. A second change in one session used to undo the first that way, so
    /// that the old password worked again and the phrase just written down did not. Fields this build does not
    /// know are kept, because the change works on the stored JSON and not on the parsed record.
    /// </summary>
    public void UpdateManifest(Action<JsonObject> change)
    {
        lock (_manifestGate)
        {
            _masterKey.AssertLive();
            var stored = StoredManifest();
            var json = JsonNode.Parse(stored.RawJson)!.AsObject();
            change(json);
            var next = VaultManifest.Parse(json.ToJsonString(Indented));
            if (next.VaultId != VaultId) throw new ObscuraException("refusing to change the vault id");

            _masterKey.AssertLive();
            Backend.Put(VaultManifest.ManifestPath, Enc.Utf8(next.RawJson));
            _manifest = next;
        }
    }

    /// <summary>The manifest as stored now, which another device may have changed since the unlock.</summary>
    internal VaultManifest StoredManifest()
    {
        VaultManifest stored;
        try
        {
            stored = ReadManifest(Backend);
        }
        catch (NotFoundException)
        {
            throw new ManifestMissingException();
        }
        return stored.VaultId == VaultId ? stored : throw AnotherVault();
    }

    private static ObscuraException AnotherVault() =>
        new("The folder now holds a different vault. Lock this one and open it again. Nothing was changed.");

    /// <summary>
    /// Replace the wrap of a password that only opened in its un-normalised form.
    ///
    /// Straight away, because no other client can open it. A folder that cannot be written must not keep
    /// someone from their files, so a failure is remembered for the app to show and tried again next time.
    /// </summary>
    private void NormalisePasswordWrap(string wrapId, string password)
    {
        try
        {
            ReplaceWrap(wrapId, PasswordWrap(_masterKey, VaultId, "Password", password, Argon2Profile.Default));
            PasswordFix = PasswordFix.Done;
        }
        catch (Exception error) when (error is ObscuraException or IOException or UnauthorizedAccessException)
        {
            PasswordFix = PasswordFix.Failed;
        }
    }

    /// <summary>Put a wrap in the place of another, keeping its label.</summary>
    internal void ReplaceWrap(string wrapId, JsonObject replacement) => UpdateManifest(manifest =>
    {
        var wraps = manifest["keyWraps"]!.AsArray();
        var index = wraps.ToList().FindIndex(wrap => VaultManifest.Text(wrap?["id"]) == wrapId);
        if (index < 0) throw new ObscuraException("The password was changed on another device. Lock the vault and open it again.");
        if (wraps[index]!["label"] is { } label) replacement["label"] = label.DeepClone();
        wraps[index] = replacement;
    });

    /// <summary>Prove a password against the manifest as stored now, and that it opens this very vault.</summary>
    internal string VerifyPassword(string password)
    {
        if (OpenWithPassword(StoredManifest(), password) is not var (key, wrapId, _)) throw new WrongPasswordException();
        AssertOurs(key);
        return wrapId;
    }

    /// <summary>The same for the recovery phrase.</summary>
    internal void VerifyRecovery(byte[] recoverySecret) =>
        AssertOurs(OpenWithRecovery(StoredManifest(), recoverySecret) ?? throw new WrongPhraseException());

    /// <summary>Check that a key from the stored manifest is the one this vault was opened with, and zero it.</summary>
    private void AssertOurs(ObscuraCrypto.MasterKey key)
    {
        var theirs = key.Raw;
        var ours = _masterKey.Raw;
        key.Destroy();
        try
        {
            if (!CryptographicOperations.FixedTimeEquals(theirs, ours)) throw AnotherVault();
        }
        finally
        {
            CryptographicOperations.ZeroMemory(theirs);
            CryptographicOperations.ZeroMemory(ours);
        }
    }

    internal JsonObject NewPasswordWrap(string password, Argon2Profile profile) =>
        PasswordWrap(_masterKey, VaultId, "Password", password, profile);

    internal JsonObject NewRecoveryWrap(byte[] recoverySecret) => RecoveryWrap(_masterKey, VaultId, recoverySecret);

    // ── paths ────────────────────────────────────────────────────────────────

    internal static string[] SplitPath(string path) => path.Split('/', StringSplitOptions.RemoveEmptyEntries);

    private string FolderPrefix(string dirId) => $"{ObscuraCrypto.DirectoryPath(_masterKey.MacKey, dirId)}/";

    private string MarkerPath(string dirId) => $"{FolderPrefix(dirId)}.dir";

    private string ObjectPath(string dirId, string name, bool isDirectory = false) =>
        FolderPrefix(dirId) + ObscuraCrypto.EncryptName(_masterKey, dirId, name, isDirectory);

    /// <summary>
    /// Encrypt a stream into an object. Everything the vault stores under its key goes through here, so the check
    /// that the key is still live after the last encryption is made in one place, at the end of
    /// <see cref="EncryptingStream"/>.
    /// </summary>
    private void Store(string objectPath, Stream source, long length, bool replace)
    {
        using var ciphertext = new EncryptingStream(source, length, _masterKey, VaultId, ChunkSize);
        Backend.Put(objectPath, ciphertext, ObscuraCrypto.CiphertextSizeOf(length, ChunkSize), replace);
    }

    /// <summary>Store a directory id, the content of pointers and markers. False when the object already exists.</summary>
    private bool PutDirectoryId(string objectPath, string dirId)
    {
        try
        {
            using var source = new MemoryStream(Enc.Utf8(dirId), writable: false);
            Store(objectPath, source, source.Length, replace: false);
            return true;
        }
        catch (AlreadyExistsException)
        {
            return false;
        }
    }

    /// <summary>
    /// The id a pointer holds, or null when there is no such folder.
    ///
    /// Asks for the object itself and not first whether it exists. Every level of every path comes through
    /// here, and over a network each question is a round trip.
    /// </summary>
    private string? ReadPointer(string pointer, string name)
    {
        try
        {
            var raw = Backend.Get(pointer);
            return Enc.FromUtf8(ObscuraCrypto.DecryptContent(OpenHeader(raw), raw));
        }
        catch (NotFoundException)
        {
            return null;
        }
        catch (Exception error) when (error is IntegrityException or FormatException_)
        {
            throw new IntegrityException($"The folder {name} cannot be opened, because the entry that points to it is damaged.");
        }
    }

    private static NotFoundException NoFolder(string name) => new($"There is no folder called {name}.");

    /// <summary>
    /// Parse a header. A key that was zeroed halfway makes it fail to verify, and "damaged" is the wrong thing
    /// to say about a file that only met a lock.
    /// </summary>
    private ObscuraCrypto.ContentHeader OpenHeader(byte[] bytes)
    {
        try
        {
            return ObscuraCrypto.ParseHeader(_masterKey.EncKey, VaultId, bytes);
        }
        catch (IntegrityException)
        {
            _masterKey.AssertLive();
            throw;
        }
    }

    /// <summary>
    /// Write the marker object for a directory.
    ///
    /// Backends are object stores with no real directories, so a marker keeps an empty directory
    /// addressable and lets <see cref="List"/> distinguish "empty" from "absent".
    /// </summary>
    private void EnsureDirectory(string dirId)
    {
        var marker = MarkerPath(dirId);
        if (Backend.Stat(marker) is null) PutDirectoryId(marker, dirId);
    }

    /// <summary>
    /// Find a folder, or with <paramref name="create"/> make it. Whoever creates holds the folder lock: two
    /// threads that both find it missing would each invent an id for it, and everything written under the id that
    /// loses is out of reach.
    /// </summary>
    private string ResolveChildDirectory(string parentDirId, string name, bool create)
    {
        var pointer = ObjectPath(parentDirId, name, isDirectory: true);
        if (ReadPointer(pointer, name) is { } existing) return existing;
        if (!create) throw NoFolder(name);

        Debug.Assert(_folderGate.IsHeldByCurrentThread);
        PutDirectoryId(pointer, ObscuraCrypto.NewDirectoryId());
        // Another device may have made the same folder in the same moment. What is stored decides.
        var dirId = ReadPointer(pointer, name) ?? throw NoFolder(name);
        EnsureDirectory(dirId);
        return dirId;
    }

    private string ResolveDirectory(IEnumerable<string> segments, bool create)
    {
        var dirId = RootDirId;
        foreach (var segment in segments) dirId = ResolveChildDirectory(dirId, segment, create);
        return dirId;
    }

    private (string DirId, string Name) ResolveParent(string path, bool create)
    {
        var segments = SplitPath(path);
        if (segments.Length == 0) throw new ObscuraException("path must not be empty");
        // The last name is checked before any folder is made for it. Refusing it afterwards left empty folders.
        ObscuraCrypto.EncryptName(_masterKey, RootDirId, segments[^1]);
        return (ResolveDirectory(segments[..^1], create), segments[^1]);
    }

    private static string InFolderOf(string path, string name)
    {
        var segments = SplitPath(path);
        return string.Join('/', segments[..^1].Append(name));
    }

    /// <summary>
    /// Nothing may be written where nothing can open it.
    ///
    /// The folder can be emptied, or swapped for another one, while the vault is open: a share that was
    /// unmounted leaves an empty folder behind. Files written there would be stored, reported as stored, and
    /// belong to no manifest.
    /// </summary>
    private void AssertManifestPresent()
    {
        if (Backend.Stat(VaultManifest.ManifestPath) is null) throw new ManifestMissingException();
    }

    /// <summary>
    /// A name chosen for a file that is being written.
    ///
    /// The object is not in storage until the write ends, so a second writer cannot see it there. Held here
    /// until then, or two photos called IMG_0001.jpg both settle on the first free name.
    /// </summary>
    private sealed class Claim(Vault vault, string name, string objectPath) : IDisposable
    {
        public string Name => name;
        public string ObjectPath => objectPath;

        public void Dispose()
        {
            lock (vault._claims)
            {
                if (vault._claims[objectPath] == 1) vault._claims.Remove(objectPath);
                else vault._claims[objectPath]--;
            }
        }
    }

    /// <summary>
    /// Find or make the folder of <paramref name="path"/> and settle on a name in it.
    ///
    /// Both under the folder lock. Otherwise the folder could be deleted in between, and the file would land in
    /// a place that nothing points to.
    /// </summary>
    private Claim ClaimPath(string path, IfExists ifExists)
    {
        lock (_folderGate)
        {
            var (dirId, name) = ResolveParent(path, create: true);
            return ClaimName(dirId, name, ifExists);
        }
    }

    private Claim ClaimName(string dirId, string wanted, IfExists ifExists)
    {
        lock (_claims)
        {
            bool Taken(string name)
            {
                var path = ObjectPath(dirId, name);
                return _claims.ContainsKey(path) || Backend.Stat(path) is not null;
            }

            var name = wanted;
            if (ifExists == IfExists.Rename) name = ObscuraCrypto.FreeName(wanted, Taken);
            else if (ifExists == IfExists.Fail && Taken(wanted)) throw NameTaken(wanted);

            var objectPath = ObjectPath(dirId, name);
            _claims[objectPath] = _claims.GetValueOrDefault(objectPath) + 1;
            return new Claim(this, name, objectPath);
        }
    }

    private static AlreadyExistsException NameTaken(string name) => new($"There is already a file called {name}.");

    // ── files ────────────────────────────────────────────────────────────────

    public string MkdirP(string path)
    {
        AssertManifestPresent();
        lock (_folderGate) return ResolveDirectory(SplitPath(path), create: true);
    }

    /// <summary>Store a file. Returns the path it was stored under, which differs only with <see cref="IfExists.Rename"/>.</summary>
    public string WriteFile(string path, byte[] plaintext, IfExists ifExists = IfExists.Fail)
    {
        using var source = new MemoryStream(plaintext, writable: false);
        return WriteFile(path, source, plaintext.Length, ifExists);
    }

    /// <summary>
    /// Store a file from a stream of known length, chunk by chunk.
    ///
    /// A source that ends early or runs long stores nothing, and neither does a vault that is locked before the
    /// last byte is encrypted.
    /// </summary>
    public string WriteFile(string path, Stream source, long length, IfExists ifExists = IfExists.Fail)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(length);
        AssertManifestPresent();
        using var claim = ClaimPath(path, ifExists);
        try
        {
            Store(claim.ObjectPath, source, length, replace: ifExists == IfExists.Replace);
        }
        catch (AlreadyExistsException)
        {
            // Another program took the name while this one was encrypting.
            throw NameTaken(claim.Name);
        }
        return InFolderOf(path, claim.Name);
    }

    public byte[] ReadFile(string path)
    {
        var raw = Fetch(path, Locate(path));
        return ObscuraCrypto.DecryptContent(OpenHeader(raw), raw);
    }

    private static NotFoundException NoFile(string path) => new($"There is no file called {SplitPath(path)[^1]}.");

    /// <summary>Read an object, and when it is not there name the file rather than its place in storage.</summary>
    private byte[] Fetch(string path, string objectPath, (long Start, long End)? range = null)
    {
        try
        {
            return Backend.Get(objectPath, range);
        }
        catch (NotFoundException)
        {
            throw NoFile(path);
        }
    }

    /// <summary>
    /// Decrypt a file into <paramref name="destination"/>, chunk by chunk. Returns its size.
    ///
    /// Each chunk is verified before it is written, but a file damaged near its end fails after the chunks
    /// before it have gone out. Whoever owns the destination has to discard it then.
    /// </summary>
    public long ReadTo(string path, Stream destination)
    {
        var objectPath = Locate(path);
        var size = Backend.Stat(objectPath) ?? throw NoFile(path);
        using var stored = Backend.Open(objectPath);

        void Fill(Span<byte> piece)
        {
            if (stored.ReadAtLeast(piece, piece.Length, throwOnEndOfStream: false) < piece.Length)
            {
                throw new IntegrityException("This file is incomplete or damaged.");
            }
        }

        var head = new byte[ObscuraCrypto.HeaderLength];
        Fill(head);
        var header = OpenHeader(head);
        ObscuraCrypto.AssertStoredSize(header, size);

        var plain = new byte[Math.Min(header.ChunkSize, header.PlaintextSize)];
        var sealedChunk = new byte[plain.Length + ObscuraCrypto.GcmTagLength];
        using var gcm = new AesGcm(header.FileKey, ObscuraCrypto.GcmTagLength);
        try
        {
            for (var i = 0; i < header.ChunkCount; i++)
            {
                var plaintext = plain.AsSpan(0, ObscuraCrypto.ChunkLength(header, i));
                var piece = sealedChunk.AsSpan(0, plaintext.Length + ObscuraCrypto.GcmTagLength);
                Fill(piece);
                ObscuraCrypto.OpenChunk(gcm, header, i, piece, plaintext);
                destination.Write(plaintext);
            }
            return header.PlaintextSize;
        }
        finally
        {
            CryptographicOperations.ZeroMemory(plain);
        }
    }

    private string Locate(string path)
    {
        var (dirId, name) = ResolveParent(path, create: false);
        return ObjectPath(dirId, name);
    }

    private ObscuraCrypto.ContentHeader HeaderAt(string path, string objectPath) =>
        OpenHeader(Fetch(path, objectPath, (0, ObscuraCrypto.HeaderLength - 1)));

    public bool Exists(string path)
    {
        try
        {
            return Backend.Stat(Locate(path)) is not null;
        }
        catch (NotFoundException)
        {
            return false;
        }
    }

    /// <summary>Plaintext size without downloading the file: reads only the 92-byte header.</summary>
    public long SizeOf(string path) => HeaderAt(path, Locate(path)).PlaintextSize;

    /// <summary>
    /// The size to show for a file, from the length of its object. Unlike <see cref="SizeOf"/> this never opens
    /// the file, so it also has an answer for one that is damaged.
    /// </summary>
    internal long ApparentSizeOf(string path)
    {
        var stored = Backend.Stat(Locate(path)) ?? throw NoFile(path);
        return ObscuraCrypto.PlaintextSizeOf(stored, ChunkSize)
            ?? Math.Max(0, stored - ObscuraCrypto.CiphertextSizeOf(0, ChunkSize));
    }

    /// <summary>Read a plaintext byte range without downloading the whole file. Past the end there is nothing.</summary>
    public byte[] ReadRange(string path, long plaintextStart, long plaintextLength)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(plaintextStart);
        ArgumentOutOfRangeException.ThrowIfNegative(plaintextLength);
        var objectPath = Locate(path);
        var header = HeaderAt(path, objectPath);
        var wanted = checked((int)Math.Min(plaintextLength, Math.Max(0, header.PlaintextSize - plaintextStart)));
        if (wanted == 0) return [];

        var firstChunk = (int)(plaintextStart / header.ChunkSize);
        var lastChunk = (int)((plaintextStart + wanted - 1) / header.ChunkSize);
        var perChunk = header.ChunkSize + ObscuraCrypto.GcmTagLength;
        var start = ObscuraCrypto.HeaderLength + (long)firstChunk * perChunk;
        var length = (long)(lastChunk - firstChunk) * perChunk
            + ObscuraCrypto.ChunkLength(header, lastChunk) + ObscuraCrypto.GcmTagLength;

        var body = Fetch(path, objectPath, (start, start + length - 1));
        if (body.Length != length) throw new IntegrityException("This file is incomplete or damaged.");
        var decrypted = new byte[length - (long)(lastChunk - firstChunk + 1) * ObscuraCrypto.GcmTagLength];
        using var gcm = new AesGcm(header.FileKey, ObscuraCrypto.GcmTagLength);
        for (int i = firstChunk, from = 0, to = 0; i <= lastChunk; i++, from += perChunk, to += header.ChunkSize)
        {
            var take = ObscuraCrypto.ChunkLength(header, i);
            ObscuraCrypto.OpenChunk(gcm, header, i, body.AsSpan(from, take + ObscuraCrypto.GcmTagLength), decrypted.AsSpan(to, take));
        }
        return decrypted.AsSpan((int)(plaintextStart - (long)firstChunk * header.ChunkSize), wanted).ToArray();
    }

    /// <summary>
    /// Give a file another path. The bytes stay where they are, so this is cheap even for video.
    ///
    /// Never replaces a file: an occupied target is refused, or stepped around with <see cref="IfExists.Rename"/>.
    /// Returns the path used.
    /// </summary>
    public string MoveFile(string from, string to, IfExists ifExists = IfExists.Fail)
    {
        if (ifExists == IfExists.Replace) throw new ArgumentException("a move never replaces a file", nameof(ifExists));
        var source = Locate(from);
        if (Backend.Stat(source) is null) throw NoFile(from);

        AssertManifestPresent();
        if (SplitPath(from).SequenceEqual(SplitPath(to))) return string.Join('/', SplitPath(to));
        using var claim = ClaimPath(to, ifExists);
        _masterKey.AssertLive();
        try
        {
            Backend.Move(source, claim.ObjectPath);
        }
        catch (AlreadyExistsException)
        {
            throw NameTaken(claim.Name);
        }
        return InFolderOf(to, claim.Name);
    }

    /// <summary>
    /// Destroy a file. There is no way back: application code should almost always call
    /// <see cref="Trash.Move"/> instead, because no support ticket undoes this in a vault nobody else can read.
    /// </summary>
    public void DeletePermanently(string path) => Backend.Delete(Locate(path));

    // ── folders ──────────────────────────────────────────────────────────────

    public IReadOnlyList<Entry> List(string path = "") => ListDetailed(path).Entries;

    public Listing ListDetailed(string path = "")
    {
        var dirId = ResolveDirectory(SplitPath(path), create: false);
        var prefix = FolderPrefix(dirId);
        var objects = Backend.ListObjects(prefix);
        // Not even the marker: the folder is absent rather than empty, and so may the whole vault be.
        if (objects.Count == 0) AssertManifestPresent();

        var entries = new List<Entry>();
        var unreadable = new List<string>();
        foreach (var stored in objects)
        {
            var storedName = stored.Path[prefix.Length..];
            var isDirectory = storedName.EndsWith(ObscuraCrypto.EncryptedDirSuffix, StringComparison.Ordinal);
            var isFile = storedName.EndsWith(ObscuraCrypto.EncryptedNameSuffix, StringComparison.Ordinal);
            // `.dir` markers and anything foreign are skipped rather than surfaced.
            if (!isDirectory && !isFile) continue;
            try
            {
                var name = ObscuraCrypto.DecryptName(_masterKey, dirId, storedName);
                entries.Add(new Entry(name, storedName, isDirectory,
                    isDirectory ? null : ObscuraCrypto.PlaintextSizeOf(stored.Size, ChunkSize), stored.Modified));
            }
            catch (ObscuraException error) when (error is not VaultLockedException)
            {
                // One stray file must not close the folder it sits in (spec section 7.5).
                unreadable.Add(storedName);
            }
        }
        // A key zeroed in the middle makes good names unreadable. That is a lock, not damage.
        _masterKey.AssertLive();

        // Code point order, NOT culture-aware comparison. Collation depends on the host locale and
        // ICU version, so a culture-aware sort would have this implementation and the phone return
        // the same directory in different orders. Presentation order is the UI's concern; this layer
        // owes callers determinism instead.
        entries.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
        return new Listing(entries, unreadable);
    }

    private static string[] UserFolder(string path)
    {
        var segments = SplitPath(path);
        if (segments.Length == 0) throw new ObscuraException("The top folder cannot be renamed or deleted.");
        if (segments[0] == InternalFolder) throw new ObscuraException($"{InternalFolder} is used by Obscura itself and stays where it is.");
        return segments;
    }

    /// <summary>
    /// Rename or move a folder. Everything inside follows, because a folder's contents hang from its id and
    /// only the pointer that names it changes.
    ///
    /// The new pointer is written before the old one goes. Interrupted in between, the folder has two names;
    /// in the other order it would have none.
    /// </summary>
    public void RenameFolder(string from, string to)
    {
        var source = UserFolder(from);
        var target = UserFolder(to);
        if (source.SequenceEqual(target)) return;
        if (target.Length > source.Length && target.Take(source.Length).SequenceEqual(source))
        {
            throw new ObscuraException("A folder cannot be moved into itself.");
        }

        lock (_folderGate)
        {
            var oldPointer = ObjectPath(ResolveDirectory(source[..^1], create: false), source[^1], isDirectory: true);
            var dirId = ReadPointer(oldPointer, source[^1]) ?? throw NoFolder(source[^1]);

            var newPointer = ObjectPath(ResolveDirectory(target[..^1], create: false), target[^1], isDirectory: true);
            if (!PutDirectoryId(newPointer, dirId))
            {
                throw new AlreadyExistsException($"There is already a folder called {target[^1]}.");
            }
            try
            {
                Backend.Delete(oldPointer);
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException or ObscuraException)
            {
                // Back to one name. The old pointer is untouched, so this loses nothing.
                Backend.Delete(newPointer);
                throw;
            }
        }
    }

    /// <summary>
    /// Remove a folder that has nothing left in it. False, and nothing removed, when it does.
    ///
    /// Checked again after the pointer is gone: a file another device adds in that moment would be out of
    /// reach, so the pointer goes back.
    /// </summary>
    internal bool RemoveEmptyFolder(string path)
    {
        var segments = UserFolder(path);
        lock (_folderGate)
        {
            var pointer = ObjectPath(ResolveDirectory(segments[..^1], create: false), segments[^1], isDirectory: true);
            var dirId = ReadPointer(pointer, segments[^1]) ?? throw NoFolder(segments[^1]);
            var marker = MarkerPath(dirId);
            var prefix = FolderPrefix(dirId);

            bool Empty()
            {
                // A file on its way into this folder is not in storage yet. Its claim says so.
                lock (_claims)
                {
                    if (_claims.Keys.Any(claimed => claimed.StartsWith(prefix, StringComparison.Ordinal))) return false;
                }
                return Backend.List(prefix).All(objectPath => objectPath == marker);
            }

            if (!Empty()) return false;
            Backend.Delete(pointer);
            if (!Empty())
            {
                PutDirectoryId(pointer, dirId);
                return false;
            }
            Backend.Delete(marker);
            return true;
        }
    }
}
