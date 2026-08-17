using System.Text.Json;
using System.Text.Json.Nodes;

namespace Obscura.Core;

/// <summary>
/// The vault manifest (<c>vault.obscura.json</c>), parsed.
///
/// It holds no secrets — only <i>wrapped</i> key blobs — so it is safe for a storage provider to
/// hold. It is also <b>unauthenticated</b>: plaintext JSON in a folder anyone with write access can
/// edit. Every field is therefore hostile input until validated, and this validation mirrors
/// <c>parseManifest</c> in the TypeScript implementation field for field. A manifest one
/// implementation accepts and another rejects is a cross-platform unlock failure.
/// </summary>
public sealed record VaultManifest(
    string Format,
    int Version,
    string VaultId,
    string CreatedAt,
    int ChunkSize,
    IReadOnlyList<KeyWrap> KeyWraps,
    /// <summary>
    /// The exact bytes this was parsed from.
    ///
    /// Kept so a key backup can embed the original rather than a re-serialisation: this parser
    /// deliberately ignores fields it does not need, and rebuilding the JSON from the parsed object
    /// would quietly drop them.
    /// </summary>
    string RawJson)
{
    public const string FormatName = "OBSCURA-1";
    public const string ManifestPath = "vault.obscura.json";

    // Bounds on a manifest-declared chunk size. Zero hangs the encryptor in a loop that never
    // advances; 2^31 makes the first write allocate until the process dies. Both are reachable from
    // a truncated file, let alone a deliberate one.
    private const int MinChunkSize = 1024;
    private const int MaxChunkSize = 64 * 1024 * 1024;

    /// <summary>
    /// Bounds on manifest-declared Argon2 cost, mirroring ARGON2_LIMITS in crypto-core/types.ts.
    /// </summary>
    /// <remarks>
    /// The chunk size above was bounded from the start and these were not, leaving the one field
    /// that goes straight to the KDF as the only unchecked one.
    /// <para>
    /// <b>The ceiling is the security property.</b> An unbounded <c>m</c> is a permanent lockout
    /// installable by anyone who can write to the storage folder: cost scales linearly, so
    /// <c>m = 4194304</c> asks for four gigabytes on every unlock attempt.
    /// </para>
    /// <para>
    /// <b>The floor is only a sanity check.</b> Rejecting a cheap wrap on read defends against
    /// nobody: an attacker who rewrites this to <c>m = 8</c> does not weaken the wrap, they break
    /// it, because the KEK no longer derives. Choosing a weak profile is a decision only the code
    /// creating a vault can make. So the floor rejects invalid values — zero and negative, which
    /// degenerate the KDF — and 8 KiB per lane is Argon2's own minimum.
    /// </para>
    /// </remarks>
    private const int MinArgonM = 8;
    private const int MaxArgonM = 1048576;
    private const int MinArgonT = 1;
    private const int MaxArgonT = 16;
    private const int MinArgonP = 1;
    private const int MaxArgonP = 4;

    internal static void AssertArgon2Params(int m, int t, int p, string label)
    {
        static void Check(int value, string name, int min, int max, string label)
        {
            if (value < min || value > max)
            {
                throw new ObscuraException(
                    $"{label} declares an out-of-range Argon2 {name}: {value} (allowed {min}–{max})");
            }
        }
        Check(m, "memory", MinArgonM, MaxArgonM, label);
        Check(t, "iteration count", MinArgonT, MaxArgonT, label);
        Check(p, "parallelism", MinArgonP, MaxArgonP, label);
    }

    public KeyWrap? WrapOfType(string type) => KeyWraps.FirstOrDefault(w => w.Type == type);

    public static VaultManifest Parse(string json)
    {
        JsonNode? root;
        try
        {
            root = JsonNode.Parse(json);
        }
        catch (JsonException error)
        {
            throw new ObscuraException($"vault manifest is not valid JSON: {error.Message}");
        }
        if (root is not JsonObject obj) throw new ObscuraException("vault manifest is not an object");

        var format = (string?)obj["format"];
        if (format != FormatName) throw new ObscuraException($"unsupported vault format: {format}");

        var version = (int?)obj["version"] ?? 0;
        if (version < 1) throw new ObscuraException("vault manifest has no usable version");

        var vaultId = (string?)obj["vaultId"];
        // vaultId goes into the header AAD, so a missing one fails much later and much less clearly
        // — as an integrity error on every file rather than as a bad manifest.
        if (string.IsNullOrEmpty(vaultId) || vaultId.Length > 256)
        {
            throw new ObscuraException("vault manifest has no usable vault id");
        }

        var chunkSize = (int?)obj["content"]?["chunkSize"]
            ?? throw new ObscuraException("vault manifest declares no chunk size");
        if (chunkSize is < MinChunkSize or > MaxChunkSize)
        {
            throw new ObscuraException($"vault manifest declares an implausible chunk size: {chunkSize}");
        }

        if (obj["keyWraps"] is not JsonArray wrapArray || wrapArray.Count == 0)
        {
            throw new ObscuraException("vault manifest has no key wraps");
        }

        var wraps = new List<KeyWrap>();
        foreach (var element in wrapArray)
        {
            if (element is not JsonObject wrap) throw new ObscuraException("malformed key wrap");
            var id = (string?)wrap["id"];
            var type = (string?)wrap["type"];
            if (id is null || type is null) throw new ObscuraException("key wrap is missing an id or type");

            var nonce = (string?)wrap["nonce"];
            var ciphertext = (string?)wrap["ciphertext"];
            if (nonce is null || ciphertext is null)
            {
                throw new ObscuraException($"key wrap {id} is missing its nonce or ciphertext");
            }

            var kdf = wrap["kdf"] as JsonObject
                ?? throw new ObscuraException($"key wrap {id} has no key-derivation parameters");
            var alg = (string?)kdf["alg"]
                ?? throw new ObscuraException($"key wrap {id} has no key-derivation parameters");

            // Defaults match ARGON2_DEFAULT in crypto-core; only used when a wrap omits them, which
            // a conforming writer never does.
            var m = (int?)kdf["m"] ?? 65536;
            var t = (int?)kdf["t"] ?? 3;
            var p = (int?)kdf["p"] ?? 1;
            if (alg == "argon2id") AssertArgon2Params(m, t, p, "vault manifest");

            wraps.Add(new KeyWrap(
                id,
                type,
                (string?)wrap["label"] ?? type,
                alg,
                (string?)kdf["salt"] ?? "",
                nonce,
                ciphertext,
                m,
                t,
                p,
                (string?)kdf["credentialId"]));
        }

        return new VaultManifest(format, version, vaultId, (string?)obj["createdAt"] ?? "", chunkSize, wraps, json);
    }
}

public sealed record KeyWrap(
    string Id,
    string Type,
    string Label,
    string KdfAlg,
    string KdfSalt,
    string Nonce,
    string Ciphertext,
    int ArgonMemoryKiB,
    int ArgonIterations,
    int ArgonParallelism,
    string? CredentialId);

/// <summary>Argon2id cost parameters. Recorded per wrap so a phone-created vault still opens here.</summary>
public sealed record Argon2Profile(int MemoryKiB, int Iterations, int Parallelism)
{
    /// <summary>Desktop default: 64 MiB. A desktop has the memory, so it should spend it.</summary>
    public static readonly Argon2Profile Default = new(65536, 3, 1);

    /// <summary>Reduced profile for phones. Never downgrade an existing wrap to this.</summary>
    public static readonly Argon2Profile Mobile = new(32768, 4, 1);
}

/// <summary>
/// The vault: paths, directories, and files on top of a storage backend.
///
/// This layer is where a third implementation is most likely to diverge invisibly. The primitives
/// have vectors and fail loudly; a directory-marker or listing-order mistake produces a vault the
/// desktop writes and the phone cannot list, which is only discovered by someone who has already
/// trusted it with their files.
/// </summary>
public sealed class Vault
{
    public VaultManifest Manifest { get; }
    public IStorageBackend Backend { get; }
    private readonly ObscuraCrypto.MasterKey _masterKey;

    public string VaultId => Manifest.VaultId;
    public int ChunkSize => Manifest.ChunkSize;
    public ObscuraCrypto.MasterKey MasterKey => _masterKey;

    private const string RootDirId = "";

    private Vault(VaultManifest manifest, ObscuraCrypto.MasterKey masterKey, IStorageBackend backend)
    {
        Manifest = manifest;
        _masterKey = masterKey;
        Backend = backend;
    }

    public sealed record Entry(string Name, string StoredName, bool IsDirectory);

    public sealed record CreateResult(Vault Vault, VaultManifest Manifest, byte[] RecoverySecret);

    public static VaultManifest ReadManifest(IStorageBackend backend) =>
        VaultManifest.Parse(Enc.FromUtf8(backend.Get(VaultManifest.ManifestPath)));

    public static Vault Attach(VaultManifest manifest, ObscuraCrypto.MasterKey masterKey, IStorageBackend backend) =>
        new(manifest, masterKey, backend);

    /// <summary>
    /// Create a vault and write its manifest.
    ///
    /// A password wrap and a recovery wrap are always created — the specification requires both,
    /// because a vault with a single unlock path is one forgotten password away from total loss.
    /// </summary>
    public static CreateResult Create(IStorageBackend backend, string password, Argon2Profile? profile = null)
    {
        profile ??= Argon2Profile.Default;
        var vaultId = "vlt_" + Enc.ToB64U(ObscuraCrypto.RandomBytes(12));
        var masterKey = ObscuraCrypto.MasterKey.Generate();

        var passwordWrap = BuildWrap(masterKey, vaultId, "password", "Password", kek: null, password, profile, null);
        var recoverySecret = ObscuraCrypto.RandomBytes(32);
        var recoveryWrap = BuildWrap(masterKey, vaultId, "recovery", "Recovery code", null, null, null, recoverySecret);

        var createdAt = DateTimeOffset.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
        var manifestJson = new JsonObject
        {
            ["format"] = VaultManifest.FormatName,
            ["version"] = 1,
            ["vaultId"] = vaultId,
            ["createdAt"] = createdAt,
            ["content"] = new JsonObject { ["chunkSize"] = ObscuraCrypto.DefaultChunkSize },
            ["keyWraps"] = new JsonArray(passwordWrap, recoveryWrap),
        };

        // Serialised, then parsed back before use. Writing a manifest this implementation cannot
        // itself read is exactly the failure that would only show up on the next launch.
        var text = manifestJson.ToJsonString(new JsonSerializerOptions { WriteIndented = true });
        var manifest = VaultManifest.Parse(text);

        backend.Put(VaultManifest.ManifestPath, Enc.Utf8(text));
        var vault = new Vault(manifest, masterKey, backend);
        vault.EnsureDirectory(RootDirId);
        return new CreateResult(vault, manifest, recoverySecret);
    }

    private static JsonObject BuildWrap(
        ObscuraCrypto.MasterKey masterKey,
        string vaultId,
        string type,
        string label,
        byte[]? kek,
        string? password,
        Argon2Profile? profile,
        byte[]? recoverySecret)
    {
        var salt = ObscuraCrypto.RandomBytes(32);
        var wrapId = "wrp_" + Enc.ToB64U(ObscuraCrypto.RandomBytes(12));
        var nonce = ObscuraCrypto.RandomBytes(ObscuraCrypto.GcmNonceLength);

        JsonObject kdf;
        if (password is not null && profile is not null)
        {
            kek = ObscuraCrypto.DeriveKekFromPassword(password, salt, profile.MemoryKiB, profile.Iterations, profile.Parallelism);
            kdf = new JsonObject
            {
                ["alg"] = "argon2id",
                ["m"] = profile.MemoryKiB,
                ["t"] = profile.Iterations,
                ["p"] = profile.Parallelism,
                ["salt"] = Enc.ToB64U(salt),
            };
        }
        else if (recoverySecret is not null)
        {
            kek = ObscuraCrypto.DeriveKekFromRecovery(recoverySecret, salt);
            kdf = new JsonObject { ["alg"] = "hkdf-sha256", ["salt"] = Enc.ToB64U(salt) };
        }
        else
        {
            throw new ObscuraException("a wrap needs either a password or a recovery secret");
        }

        var sealedKey = ObscuraCrypto.SealMasterKey(kek!, nonce, masterKey.Raw, vaultId, wrapId, type);
        System.Security.Cryptography.CryptographicOperations.ZeroMemory(kek!);

        return new JsonObject
        {
            ["id"] = wrapId,
            ["type"] = type,
            ["label"] = label,
            ["kdf"] = kdf,
            ["nonce"] = Enc.ToB64U(nonce),
            ["ciphertext"] = Enc.ToB64U(sealedKey),
            ["createdAt"] = DateTimeOffset.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ"),
        };
    }

    /// <summary>
    /// Unlock with a password.
    ///
    /// Returns null on failure rather than distinguishing wrong-password from corrupt-wrap from
    /// wrong-vault: an attacker probing a vault must learn only "it failed".
    /// </summary>
    public static Vault? UnlockWithPassword(IStorageBackend backend, VaultManifest manifest, string password)
    {
        var wrap = manifest.WrapOfType("password");
        if (wrap is null) return null;

        var kek = ObscuraCrypto.DeriveKekFromPassword(
            password, Enc.FromB64U(wrap.KdfSalt), wrap.ArgonMemoryKiB, wrap.ArgonIterations, wrap.ArgonParallelism);
        try
        {
            var raw = ObscuraCrypto.OpenMasterKey(
                kek, Enc.FromB64U(wrap.Nonce), Enc.FromB64U(wrap.Ciphertext), manifest.VaultId, wrap.Id, wrap.Type);
            return new Vault(manifest, new ObscuraCrypto.MasterKey(raw), backend);
        }
        catch (ObscuraException)
        {
            return null;
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(kek);
        }
    }

    public static Vault? UnlockWithPassword(IStorageBackend backend, string password) =>
        UnlockWithPassword(backend, ReadManifest(backend), password);

    /// <summary>
    /// Unlock with the 32-byte recovery secret — the bytes a phrase or short code decodes to.
    ///
    /// The caller owns <paramref name="recoverySecret"/> and should zero it afterwards.
    /// </summary>
    public static Vault? UnlockWithRecovery(IStorageBackend backend, VaultManifest manifest, byte[] recoverySecret)
    {
        var wrap = manifest.WrapOfType("recovery");
        if (wrap is null) return null;

        var kek = ObscuraCrypto.DeriveKekFromRecovery(recoverySecret, Enc.FromB64U(wrap.KdfSalt));
        try
        {
            var raw = ObscuraCrypto.OpenMasterKey(
                kek, Enc.FromB64U(wrap.Nonce), Enc.FromB64U(wrap.Ciphertext), manifest.VaultId, wrap.Id, wrap.Type);
            return new Vault(manifest, new ObscuraCrypto.MasterKey(raw), backend);
        }
        catch (ObscuraException)
        {
            return null;
        }
        finally
        {
            System.Security.Cryptography.CryptographicOperations.ZeroMemory(kek);
        }
    }

    public void Lock() => _masterKey.Destroy();

    // ── paths ────────────────────────────────────────────────────────────────

    private static IReadOnlyList<string> SplitPath(string path) =>
        path.Split('/').Where(segment => segment.Length > 0 && segment != "." && segment != "..").ToList();

    private string FilePathFor(string dirId, string storedName) =>
        $"{ObscuraCrypto.DirectoryPath(_masterKey.MacKey, dirId)}/{storedName}";

    /// <summary>
    /// Write the marker object for a directory.
    ///
    /// Backends are object stores with no real directories, so a marker keeps an empty directory
    /// addressable and lets <see cref="List"/> distinguish "empty" from "absent".
    /// </summary>
    private void EnsureDirectory(string dirId)
    {
        var marker = $"{ObscuraCrypto.DirectoryPath(_masterKey.MacKey, dirId)}/.dir";
        if (Backend.Stat(marker) is null)
        {
            Backend.Put(marker, ObscuraCrypto.EncryptContent(_masterKey.EncKey, VaultId, Enc.Utf8(dirId), ChunkSize));
        }
    }

    private string ResolveChildDirectory(string parentDirId, string name, bool create)
    {
        var storedName = ObscuraCrypto.EncryptName(_masterKey, parentDirId, name, isDirectory: true);
        var objectPath = FilePathFor(parentDirId, storedName);

        if (Backend.Stat(objectPath) is not null)
        {
            var raw = Backend.Get(objectPath);
            return Enc.FromUtf8(ObscuraCrypto.DecryptContent(_masterKey.EncKey, VaultId, raw));
        }
        if (!create) throw new NotFoundException($"no such directory: {name}");

        var childDirId = ObscuraCrypto.NewDirectoryId();
        Backend.Put(objectPath, ObscuraCrypto.EncryptContent(_masterKey.EncKey, VaultId, Enc.Utf8(childDirId), ChunkSize));
        EnsureDirectory(childDirId);
        return childDirId;
    }

    private (string DirId, string Name) ResolveParent(string path, bool create)
    {
        var segments = SplitPath(path);
        if (segments.Count == 0) throw new ObscuraException("path must not be empty");
        var dirId = RootDirId;
        for (var i = 0; i < segments.Count - 1; i++) dirId = ResolveChildDirectory(dirId, segments[i], create);
        return (dirId, segments[^1]);
    }

    public string MkdirP(string path)
    {
        var dirId = RootDirId;
        foreach (var segment in SplitPath(path)) dirId = ResolveChildDirectory(dirId, segment, create: true);
        return dirId;
    }

    public void WriteFile(string path, byte[] plaintext)
    {
        var (dirId, name) = ResolveParent(path, create: true);
        var storedName = ObscuraCrypto.EncryptName(_masterKey, dirId, name);
        Backend.Put(
            FilePathFor(dirId, storedName),
            ObscuraCrypto.EncryptContent(_masterKey.EncKey, VaultId, plaintext, ChunkSize));
    }

    public byte[] ReadFile(string path)
    {
        var (dirId, name) = ResolveParent(path, create: false);
        var storedName = ObscuraCrypto.EncryptName(_masterKey, dirId, name);
        return ObscuraCrypto.DecryptContent(_masterKey.EncKey, VaultId, Backend.Get(FilePathFor(dirId, storedName)));
    }

    public bool Exists(string path)
    {
        try
        {
            var (dirId, name) = ResolveParent(path, create: false);
            return Backend.Stat(FilePathFor(dirId, ObscuraCrypto.EncryptName(_masterKey, dirId, name))) is not null;
        }
        catch (NotFoundException)
        {
            return false;
        }
    }

    /// <summary>Plaintext size without downloading the file — reads only the 92-byte header.</summary>
    public long SizeOf(string path)
    {
        var (dirId, name) = ResolveParent(path, create: false);
        var storedName = ObscuraCrypto.EncryptName(_masterKey, dirId, name);
        var header = Backend.Get(FilePathFor(dirId, storedName), (0, ObscuraCrypto.HeaderLength - 1));
        return ObscuraCrypto.ParseHeader(_masterKey.EncKey, VaultId, header).PlaintextSize;
    }

    /// <summary>Read a plaintext byte range without downloading the whole file.</summary>
    public byte[] ReadRange(string path, long plaintextStart, long plaintextLength)
    {
        var (dirId, name) = ResolveParent(path, create: false);
        var storedName = ObscuraCrypto.EncryptName(_masterKey, dirId, name);
        var objectPath = FilePathFor(dirId, storedName);

        var header = ObscuraCrypto.ParseHeader(
            _masterKey.EncKey, VaultId, Backend.Get(objectPath, (0, ObscuraCrypto.HeaderLength - 1)));

        var clampedEnd = Math.Min(plaintextStart + plaintextLength, header.PlaintextSize);
        var firstChunk = (int)(plaintextStart / header.ChunkSize);
        var lastChunk = Math.Min(
            header.ChunkCount - 1,
            Math.Max(firstChunk, (int)((clampedEnd + header.ChunkSize - 1) / header.ChunkSize) - 1));
        var perChunk = header.ChunkSize + ObscuraCrypto.GcmTagLength;
        var start = ObscuraCrypto.HeaderLength + (long)firstChunk * perChunk;

        long end = start;
        for (var i = firstChunk; i <= lastChunk; i++)
        {
            var remaining = header.PlaintextSize - (long)i * header.ChunkSize;
            end += Math.Min(header.ChunkSize, Math.Max(0, remaining)) + ObscuraCrypto.GcmTagLength;
        }

        var body = Backend.Get(objectPath, (start, end - 1));
        using var output = new MemoryStream();
        var offset = 0;
        for (var i = firstChunk; i <= lastChunk; i++)
        {
            var remaining = header.PlaintextSize - (long)i * header.ChunkSize;
            var take = (int)Math.Min(header.ChunkSize, Math.Max(0, remaining)) + ObscuraCrypto.GcmTagLength;
            output.Write(ObscuraCrypto.DecryptChunk(header, i, body.AsSpan(offset, take)));
            offset += take;
        }

        var skip = (int)(plaintextStart - (long)firstChunk * header.ChunkSize);
        var decrypted = output.ToArray();
        var available = Math.Max(0, decrypted.Length - skip);
        return decrypted.AsSpan(skip, (int)Math.Min(plaintextLength, available)).ToArray();
    }

    public IReadOnlyList<Entry> List(string path = "")
    {
        var dirId = RootDirId;
        foreach (var segment in SplitPath(path)) dirId = ResolveChildDirectory(dirId, segment, create: false);

        var prefix = $"{ObscuraCrypto.DirectoryPath(_masterKey.MacKey, dirId)}/";
        var entries = new List<Entry>();
        foreach (var objectPath in Backend.List(prefix))
        {
            var storedName = objectPath[prefix.Length..];
            var isDirectory = storedName.EndsWith(ObscuraCrypto.EncryptedDirSuffix, StringComparison.Ordinal);
            var isFile = storedName.EndsWith(ObscuraCrypto.EncryptedNameSuffix, StringComparison.Ordinal);
            // `.dir` markers and anything foreign are skipped rather than surfaced.
            if (!isDirectory && !isFile) continue;
            entries.Add(new Entry(ObscuraCrypto.DecryptName(_masterKey, dirId, storedName), storedName, isDirectory));
        }

        // Code point order, NOT culture-aware comparison. Collation depends on the host locale and
        // ICU version, so a culture-aware sort would have this implementation and the phone return
        // the same directory in different orders. Presentation order is the UI's concern; this layer
        // owes callers determinism instead.
        entries.Sort((a, b) => string.CompareOrdinal(a.Name, b.Name));
        return entries;
    }
}
