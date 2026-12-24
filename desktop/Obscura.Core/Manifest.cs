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
    public const int FormatVersion = 1;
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
                throw new DamagedManifestException(
                    $"{label} asks for an Argon2 {name} of {value}, and only {min} to {max} is allowed.");
            }
        }
        Check(m, "memory cost", MinArgonM, MaxArgonM, label);
        Check(t, "iteration count", MinArgonT, MaxArgonT, label);
        Check(p, "parallelism", MinArgonP, MaxArgonP, label);
    }

    public KeyWrap? WrapOfType(string type) => KeyWraps.FirstOrDefault(w => w.Type == type);

    public static VaultManifest Parse(string json)
    {
        try
        {
            return ParseFields(json);
        }
        catch (Exception error) when (error is not ObscuraException)
        {
            // Not JSON, a value of the wrong type, a key that appears twice. The JSON library has its own
            // exception for each, and none of them means anything to the person reading the message.
            throw Damaged("it cannot be read", error);
        }
    }

    private static DamagedManifestException Damaged(string what, Exception? cause = null) =>
        new($"The file that opens this vault ({ManifestPath}) is damaged: {what}. Restore it from a key backup.", cause);

    /// <summary>
    /// A whole number, or null. <c>262144.0</c> counts: it is the same number in JSON, and the other two
    /// implementations read it as one.
    /// </summary>
    internal static int? Int(JsonNode? node)
    {
        if (node is not JsonValue value) return null;
        if (value.TryGetValue(out int whole)) return whole;
        return value.TryGetValue(out double number) && number == Math.Floor(number) && Math.Abs(number) <= int.MaxValue
            ? (int)number
            : null;
    }

    internal static string? Text(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue(out string? text) ? text : null;

    private static VaultManifest ParseFields(string json)
    {
        // Some editors put a byte order mark in front. The browser drops it without a word.
        if (JsonNode.Parse(json.TrimStart('\uFEFF')) is not JsonObject obj) throw Damaged("it is not a manifest");

        var format = Text(obj["format"]);
        if (format == "obscura-key-backup")
        {
            throw Damaged("a key backup was saved under this name, and it is a wrapper around the real file");
        }
        if (format is not null && format != FormatName && format.StartsWith("OBSCURA-", StringComparison.Ordinal))
        {
            throw new NewerVersionException();
        }
        if (format != FormatName) throw Damaged($"its format is {format ?? "missing"}");

        // Before anything else is looked at: a later version may have changed what the other fields mean.
        var version = Int(obj["version"]) ?? 0;
        if (version > FormatVersion) throw new NewerVersionException();
        if (version < 1) throw Damaged("it has no usable version");

        var vaultId = Text(obj["vaultId"]);
        // vaultId goes into the header AAD, so a missing one fails much later and much less clearly:
        // as an integrity error on every file rather than as a bad manifest.
        if (string.IsNullOrEmpty(vaultId) || vaultId.Length > 256) throw Damaged("it has no usable vault id");

        var chunkSize = Int((obj["content"] as JsonObject)?["chunkSize"]);
        if (chunkSize is null or < MinChunkSize or > MaxChunkSize)
        {
            throw Damaged($"its chunk size is {chunkSize?.ToString() ?? "missing"}");
        }

        if (obj["keyWraps"] is not JsonArray wrapArray || wrapArray.Count == 0) throw Damaged("it holds no keys");

        var wraps = new List<KeyWrap>();
        foreach (var element in wrapArray)
        {
            if (element is not JsonObject wrap || Text(wrap["id"]) is not { } id || Text(wrap["type"]) is not { } type)
            {
                throw Damaged("one of its keys has no id or type");
            }
            if (Text(wrap["nonce"]) is not { } nonce || Text(wrap["ciphertext"]) is not { } ciphertext)
            {
                throw Damaged($"key {id} is incomplete");
            }
            if (wrap["kdf"] is not JsonObject kdf || Text(kdf["alg"]) is not { } alg)
            {
                throw Damaged($"key {id} does not say how it is derived");
            }

            // Defaults match ARGON2_DEFAULT in crypto-core; only used when a wrap omits them, which
            // a conforming writer never does. A value that is there and is not a number is damage.
            int Cost(string name, int fallback) =>
                kdf[name] is null ? fallback : Int(kdf[name]) ?? throw Damaged($"key {id} has an unusable cost");
            var m = Cost("m", 65536);
            var t = Cost("t", 3);
            var p = Cost("p", 1);
            if (alg == "argon2id") AssertArgon2Params(m, t, p, $"The file that opens this vault ({ManifestPath})");

            wraps.Add(new KeyWrap(
                id,
                type,
                Text(wrap["label"]) ?? type,
                alg,
                Text(kdf["salt"]) ?? "",
                nonce,
                ciphertext,
                m,
                t,
                p,
                Text(kdf["credentialId"]),
                Text(wrap["createdAt"])));
        }

        return new VaultManifest(format, version, vaultId, Text(obj["createdAt"]) ?? "", chunkSize.Value, wraps, json);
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
    string? CredentialId,
    string? CreatedAt = null)
{
    /// <summary>
    /// The wrap's bytes, checked.
    ///
    /// Checked here and not while parsing. One damaged wrap must not close a vault that still opens another
    /// way, and it must not be reported as a wrong password either.
    /// </summary>
    internal (byte[] Salt, byte[] Nonce, byte[] Ciphertext) Decode()
    {
        try
        {
            var salt = Enc.FromB64U(KdfSalt);
            var nonce = Enc.FromB64U(Nonce);
            var ciphertext = Enc.FromB64U(Ciphertext);
            if (salt.Length >= 8 && nonce.Length == ObscuraCrypto.GcmNonceLength
                && ciphertext.Length == ObscuraCrypto.MasterKeyLength + ObscuraCrypto.GcmTagLength)
            {
                return (salt, nonce, ciphertext);
            }
        }
        catch (FormatException)
        {
            // Not base64url. Same answer as a wrong length.
        }
        throw new DamagedManifestException(
            $"The key for your {(Type == "recovery" ? "recovery phrase" : Type)} is damaged in {VaultManifest.ManifestPath}. " +
            $"Use {(Type == "recovery" ? "your password" : "your recovery phrase")}, or restore the file from a key backup.");
    }
}

/// <summary>Argon2id cost parameters. Recorded per wrap so a phone-created vault still opens here.</summary>
public sealed record Argon2Profile(int MemoryKiB, int Iterations, int Parallelism)
{
    /// <summary>Desktop default: 64 MiB. A desktop has the memory, so it should spend it.</summary>
    public static readonly Argon2Profile Default = new(65536, 3, 1);

    /// <summary>Reduced profile for phones. Never downgrade an existing wrap to this.</summary>
    public static readonly Argon2Profile Mobile = new(32768, 4, 1);
}

