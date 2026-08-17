using System.Security.Cryptography;
using System.Text;
using Org.BouncyCastle.Crypto.Engines;
using Org.BouncyCastle.Crypto.Generators;
using Org.BouncyCastle.Crypto.Modes;
using Org.BouncyCastle.Crypto.Parameters;

namespace Obscura.Core;

/// <summary>Base type for every error this library raises.</summary>
public class ObscuraException(string message) : Exception(message);

/// <summary>Ciphertext failed authentication: tampered, truncated, reordered, or from another vault.</summary>
public sealed class IntegrityException(string message) : ObscuraException(message);

/// <summary>Input did not conform to the OBSCURA-1 format.</summary>
public sealed class FormatException_(string message) : ObscuraException(message);

/// <summary>
/// The OBSCURA-1 primitives, in C#.
///
/// The third independent implementation of this format. It is not here for variety: two
/// implementations agreeing proves they match each other, and a third one written from the
/// specification rather than by porting the code is the closest thing available to a check that the
/// *specification* is what both of them actually implement. It is held to the same
/// <c>vectors/*.json</c> as the other two, and a mismatch is a release blocker rather than a
/// desktop-only bug.
///
/// Where the primitives come from, and why:
/// - <b>AES-256-GCM</b> and <b>HKDF-SHA256</b>: the BCL. Hardware-accelerated and well exercised.
/// - <b>AES-256-GCM-SIV</b> and <b>Argon2id</b>: BouncyCastle. Neither exists in the BCL, and both
///   are the wrong things to hand-roll — a subtly wrong GCM-SIV still produces plausible ciphertext,
///   and the vault only stops working when a file cannot be found again.
/// </summary>
public static class ObscuraCrypto
{
    public const int MasterKeyLength = 64;
    public const int SubkeyLength = 32;
    public const int GcmNonceLength = 12;
    public const int GcmTagLength = 16;
    public const int NonceSeedLength = 8;
    public const int HeaderLength = 92;
    public const int DefaultChunkSize = 262144;

    /// <summary>Fixed 8-byte file magic: ASCII "OBSCURA1".</summary>
    public static ReadOnlySpan<byte> Magic => "OBSCURA1"u8;

    public static byte[] RandomBytes(int length) => RandomNumberGenerator.GetBytes(length);

    // ── master key ───────────────────────────────────────────────────────────

    /// <summary>
    /// An unlocked vault's root secret.
    ///
    /// Hold it for as short a time as possible and call <see cref="Destroy"/> on lock. Like the other
    /// implementations this is best-effort — the CLR gives no guarantee a copy is not still resident
    /// after a GC — but it removes the obvious window.
    /// </summary>
    public sealed class MasterKey
    {
        public byte[] EncKey { get; }
        public byte[] MacKey { get; }
        public byte[] FilenameKey { get; }
        public bool Destroyed { get; private set; }

        public MasterKey(byte[] raw)
        {
            if (raw.Length != MasterKeyLength)
            {
                throw new ObscuraException($"master key must be {MasterKeyLength} bytes, got {raw.Length}");
            }
            EncKey = raw[..SubkeyLength];
            MacKey = raw[SubkeyLength..MasterKeyLength];
            FilenameKey = HkdfSha256(EncKey, MacKey, "obscura/v1/filename");
        }

        public static MasterKey Generate() => new(RandomBytes(MasterKeyLength));

        /// <summary>The 64-byte serialised form. Only ever passed to a wrap operation.</summary>
        public byte[] Raw
        {
            get
            {
                if (Destroyed) throw new ObscuraException("master key has been destroyed — the vault is locked");
                return Enc.Concat(EncKey, MacKey);
            }
        }

        public void Destroy()
        {
            CryptographicOperations.ZeroMemory(EncKey);
            CryptographicOperations.ZeroMemory(MacKey);
            CryptographicOperations.ZeroMemory(FilenameKey);
            Destroyed = true;
        }
    }

    // ── key derivation ───────────────────────────────────────────────────────

    /// <summary>
    /// Password to KEK.
    ///
    /// Argon2id is memory-hard, which is the entire point: it makes offline cracking of a stolen wrap
    /// expensive in a way no fast hash can. The cost parameters are read from the wrap rather than
    /// assumed, so a vault created on a phone at reduced cost still opens here.
    /// </summary>
    public static byte[] DeriveKekFromPassword(string password, byte[] salt, int memoryKiB, int iterations, int parallelism)
    {
        // NFKC on every platform. Dropping it on one means a password typed on the phone will not
        // open the vault on the desktop, and the failure looks exactly like a wrong password.
        var normalized = Enc.Utf8(password.Normalize(NormalizationForm.FormKC));

        var generator = new Argon2BytesGenerator();
        generator.Init(
            new Argon2Parameters.Builder(Argon2Parameters.Argon2id)
                .WithVersion(Argon2Parameters.Version13)
                .WithSalt(salt)
                .WithMemoryAsKB(memoryKiB)
                .WithIterations(iterations)
                .WithParallelism(parallelism)
                .Build());

        var output = new byte[SubkeyLength];
        generator.GenerateBytes(normalized, output);
        CryptographicOperations.ZeroMemory(normalized);
        return output;
    }

    /// <summary>
    /// Recovery secret to KEK.
    ///
    /// The secret is already 256 bits of CSPRNG output, so there is nothing for a memory-hard KDF to
    /// defend. HKDF is the correct primitive for extracting from a uniformly random secret.
    /// </summary>
    public static byte[] DeriveKekFromRecovery(byte[] recoverySecret, byte[] salt) =>
        HkdfSha256(recoverySecret, salt, "obscura/v1/recovery");

    public static byte[] DeriveKekFromPrf(byte[] prfOutput, byte[] salt) =>
        HkdfSha256(prfOutput, salt, "obscura/v1/passkey");

    public static byte[] HkdfSha256(byte[] ikm, byte[] salt, string info, int length = SubkeyLength) =>
        HKDF.DeriveKey(HashAlgorithmName.SHA256, ikm, length, salt, Enc.Utf8(info));

    // ── key wrapping ─────────────────────────────────────────────────────────

    private static byte[] WrapAad(string vaultId, string wrapId, string type) =>
        Enc.Utf8($"obscura/v1/wrap|{vaultId}|{wrapId}|{type}");

    public static byte[] SealMasterKey(byte[] kek, byte[] nonce, byte[] plaintext, string vaultId, string wrapId, string type)
    {
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[GcmTagLength];
        using var gcm = new AesGcm(kek, GcmTagLength);
        gcm.Encrypt(nonce, plaintext, ciphertext, tag, WrapAad(vaultId, wrapId, type));
        return Enc.Concat(ciphertext, tag);
    }

    public static byte[] OpenMasterKey(byte[] kek, byte[] nonce, byte[] sealedBytes, string vaultId, string wrapId, string type)
    {
        if (sealedBytes.Length < GcmTagLength) throw new IntegrityException("wrap is too short");
        var ciphertext = sealedBytes[..^GcmTagLength];
        var tag = sealedBytes[^GcmTagLength..];
        var plaintext = new byte[ciphertext.Length];
        try
        {
            using var gcm = new AesGcm(kek, GcmTagLength);
            gcm.Decrypt(nonce, ciphertext, tag, plaintext, WrapAad(vaultId, wrapId, type));
        }
        catch (CryptographicException)
        {
            // Never surface the underlying cause: wrong password, corrupt blob, and wrong vault must
            // be indistinguishable to anyone probing the vault.
            throw new IntegrityException("unable to unlock vault with the supplied credential");
        }
        return plaintext;
    }

    /// <summary>
    /// AES-256-GCM for callers outside the content path.
    ///
    /// Exposed for the sealed key backup, which encrypts a whole manifest rather than a vault
    /// object. Thin named wrappers so the AAD is always an explicit argument — a GCM helper with a
    /// defaulted or optional AAD is how context binding quietly goes missing.
    /// </summary>
    public static byte[] AesGcmSeal(byte[] key, byte[] nonce, byte[] plaintext, byte[] aad)
    {
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[GcmTagLength];
        using var gcm = new AesGcm(key, GcmTagLength);
        gcm.Encrypt(nonce, plaintext, ciphertext, tag, aad);
        return Enc.Concat(ciphertext, tag);
    }

    public static byte[] AesGcmOpen(byte[] key, byte[] nonce, byte[] sealedBytes, byte[] aad)
    {
        if (sealedBytes.Length < GcmTagLength) throw new IntegrityException("sealed blob is too short");
        var ciphertext = sealedBytes[..^GcmTagLength];
        var tag = sealedBytes[^GcmTagLength..];
        var plaintext = new byte[ciphertext.Length];
        using var gcm = new AesGcm(key, GcmTagLength);
        gcm.Decrypt(nonce, ciphertext, tag, plaintext, aad);
        return plaintext;
    }

    // ── content ──────────────────────────────────────────────────────────────

    public sealed record ContentHeader(
        byte[] FileKey,
        byte[] NonceSeed,
        long PlaintextSize,
        int ChunkSize,
        int ChunkCount,
        byte[] HeaderTag);

    public static int ChunkCountFor(long plaintextSize, int chunkSize) =>
        (int)Math.Max(1, (plaintextSize + chunkSize - 1) / chunkSize);

    public static long CiphertextSizeOf(long plaintextSize, int chunkSize = DefaultChunkSize) =>
        HeaderLength + plaintextSize + (long)GcmTagLength * ChunkCountFor(plaintextSize, chunkSize);

    private static byte[] HeaderAad(string vaultId) =>
        Enc.Concat(Magic.ToArray(), [0, 1], [0, 0], Enc.Utf8(vaultId));

    private static byte[] ChunkNonce(byte[] nonceSeed, int index) =>
        Enc.Concat(nonceSeed, Enc.UInt32Be((uint)index));

    private static byte[] ChunkAad(byte[] headerTag, int index, int chunkCount) =>
        Enc.Concat(headerTag, Enc.UInt32Be((uint)index), Enc.UInt32Be((uint)chunkCount));

    public static (byte[] Bytes, ContentHeader Header) BuildHeader(
        byte[] encKey,
        string vaultId,
        long plaintextSize,
        int chunkSize = DefaultChunkSize,
        byte[]? fileKey = null,
        byte[]? nonceSeed = null,
        byte[]? headerNonce = null)
    {
        fileKey ??= RandomBytes(SubkeyLength);
        nonceSeed ??= RandomBytes(NonceSeedLength);
        headerNonce ??= RandomBytes(GcmNonceLength);

        // payload layout: fileKey[0..32) nonceSeed[32..40) plaintextSize[40..48) chunkSize[48..52)
        var payload = Enc.Concat(fileKey, nonceSeed, Enc.UInt64Be((ulong)plaintextSize), Enc.UInt32Be((uint)chunkSize));
        if (payload.Length != 52) throw new FormatException_("header payload length mismatch");

        var sealedHeader = new byte[payload.Length];
        var tag = new byte[GcmTagLength];
        using (var gcm = new AesGcm(encKey, GcmTagLength))
        {
            gcm.Encrypt(headerNonce, payload, sealedHeader, tag, HeaderAad(vaultId));
        }

        var cipher = Enc.Concat(sealedHeader, tag);
        var bytes = Enc.Concat(Magic.ToArray(), [0, 1], [0, 0], headerNonce, cipher);
        if (bytes.Length != HeaderLength) throw new FormatException_("header length mismatch");

        return (bytes, new ContentHeader(
            fileKey, nonceSeed, plaintextSize, chunkSize,
            ChunkCountFor(plaintextSize, chunkSize), tag));
    }

    public static ContentHeader ParseHeader(byte[] encKey, string vaultId, ReadOnlySpan<byte> bytes)
    {
        if (bytes.Length < HeaderLength) throw new FormatException_("truncated header");
        if (!CryptographicOperations.FixedTimeEquals(bytes[..8], Magic)) throw new FormatException_("not an OBSCURA-1 file");

        var version = (bytes[8] << 8) | bytes[9];
        if (version != 1) throw new FormatException_($"unsupported format version {version}");

        var headerNonce = bytes.Slice(12, GcmNonceLength).ToArray();
        var body = bytes[24..HeaderLength];
        var ciphertext = body[..^GcmTagLength].ToArray();
        var tag = body[^GcmTagLength..].ToArray();

        var payload = new byte[ciphertext.Length];
        try
        {
            using var gcm = new AesGcm(encKey, GcmTagLength);
            gcm.Decrypt(headerNonce, ciphertext, tag, payload, HeaderAad(vaultId));
        }
        catch (CryptographicException)
        {
            throw new IntegrityException("file header failed authentication — wrong key, wrong vault, or tampered");
        }

        var plaintextSize = (long)Enc.ReadUInt64Be(payload, SubkeyLength + NonceSeedLength);
        var chunkSize = (int)Enc.ReadUInt32Be(payload, SubkeyLength + NonceSeedLength + 8);
        if (chunkSize <= 0 || chunkSize > 64 * 1024 * 1024) throw new FormatException_("implausible chunk size");

        return new ContentHeader(
            payload[..SubkeyLength],
            payload[SubkeyLength..(SubkeyLength + NonceSeedLength)],
            plaintextSize,
            chunkSize,
            ChunkCountFor(plaintextSize, chunkSize),
            tag);
    }

    public static byte[] EncryptChunk(ContentHeader header, int index, ReadOnlySpan<byte> plaintext)
    {
        if (index < 0 || index >= header.ChunkCount)
        {
            throw new FormatException_($"chunk index {index} out of range (0..{header.ChunkCount - 1})");
        }
        var ciphertext = new byte[plaintext.Length];
        var tag = new byte[GcmTagLength];
        using var gcm = new AesGcm(header.FileKey, GcmTagLength);
        gcm.Encrypt(ChunkNonce(header.NonceSeed, index), plaintext, ciphertext, tag,
            ChunkAad(header.HeaderTag, index, header.ChunkCount));
        return Enc.Concat(ciphertext, tag);
    }

    public static byte[] DecryptChunk(ContentHeader header, int index, ReadOnlySpan<byte> sealedChunk)
    {
        if (index < 0 || index >= header.ChunkCount)
        {
            throw new FormatException_($"chunk index {index} out of range (0..{header.ChunkCount - 1})");
        }
        if (sealedChunk.Length < GcmTagLength) throw new IntegrityException($"chunk {index} is too short");

        var ciphertext = sealedChunk[..^GcmTagLength];
        var tag = sealedChunk[^GcmTagLength..];
        var plaintext = new byte[ciphertext.Length];
        try
        {
            using var gcm = new AesGcm(header.FileKey, GcmTagLength);
            gcm.Decrypt(ChunkNonce(header.NonceSeed, index), ciphertext, tag, plaintext,
                ChunkAad(header.HeaderTag, index, header.ChunkCount));
        }
        catch (CryptographicException)
        {
            // Binding index and chunkCount into the AAD means reordering, truncation, extension, and
            // cross-file transplantation all land here rather than silently producing wrong plaintext.
            throw new IntegrityException($"chunk {index} failed authentication");
        }
        return plaintext;
    }

    public static byte[] EncryptContent(
        byte[] encKey,
        string vaultId,
        byte[] plaintext,
        int chunkSize = DefaultChunkSize,
        byte[]? fileKey = null,
        byte[]? nonceSeed = null,
        byte[]? headerNonce = null)
    {
        var (bytes, header) = BuildHeader(encKey, vaultId, plaintext.Length, chunkSize, fileKey, nonceSeed, headerNonce);
        using var output = new MemoryStream();
        output.Write(bytes);
        for (var i = 0; i < header.ChunkCount; i++)
        {
            var start = (long)i * chunkSize;
            var take = (int)Math.Min(chunkSize, Math.Max(0, plaintext.Length - start));
            output.Write(EncryptChunk(header, i, plaintext.AsSpan((int)start, take)));
        }
        return output.ToArray();
    }

    public static byte[] DecryptContent(byte[] encKey, string vaultId, byte[] ciphertext)
    {
        var header = ParseHeader(encKey, vaultId, ciphertext);
        var expected = CiphertextSizeOf(header.PlaintextSize, header.ChunkSize);
        if (ciphertext.Length != expected)
        {
            throw new IntegrityException(
                $"ciphertext length {ciphertext.Length} does not match the authenticated size {expected}");
        }

        using var output = new MemoryStream();
        var offset = HeaderLength;
        for (var i = 0; i < header.ChunkCount; i++)
        {
            var remaining = header.PlaintextSize - (long)i * header.ChunkSize;
            var take = (int)Math.Min(header.ChunkSize, Math.Max(0, remaining)) + GcmTagLength;
            output.Write(DecryptChunk(header, i, ciphertext.AsSpan(offset, take)));
            offset += take;
        }
        return output.ToArray();
    }

    // ── names ────────────────────────────────────────────────────────────────

    public const string EncryptedNameSuffix = ".obs";
    public const string EncryptedDirSuffix = ".obsd";

    /// <summary>Longest stored object name any backend here accepts; Drive allows 255 UTF-8 bytes.</summary>
    public const int MaxStoredNameBytes = 250;

    private static byte[] FilenameNonce(byte[] macKey, string dirId)
    {
        using var hmac = new HMACSHA256(macKey);
        return hmac.ComputeHash(Enc.Concat(Enc.Utf8("obscura/v1/fnonce"), Enc.Utf8(dirId)))[..GcmNonceLength];
    }

    /// <summary>
    /// Deterministic filename encryption, via AES-256-GCM-SIV (RFC 8452).
    ///
    /// The same name in the same directory must always produce the same ciphertext, or looking a file
    /// up would mean decrypting every entry in the folder. Deterministic encryption under an ordinary
    /// AEAD would be a nonce-reuse catastrophe; GCM-SIV is built to survive exactly that. The residual
    /// leak is the intended minimum: an observer learns that two identical names in one directory are
    /// identical, and nothing else.
    /// </summary>
    private static GcmSivBlockCipher Siv(byte[] key, byte[] nonce, byte[] aad, bool forEncryption)
    {
        var cipher = new GcmSivBlockCipher(new AesEngine());
        cipher.Init(forEncryption, new AeadParameters(new KeyParameter(key), GcmTagLength * 8, nonce, aad));
        return cipher;
    }

    private static byte[] RunAead(GcmSivBlockCipher cipher, byte[] input)
    {
        var output = new byte[cipher.GetOutputSize(input.Length)];
        var written = cipher.ProcessBytes(input, 0, input.Length, output, 0);
        written += cipher.DoFinal(output, written);
        return written == output.Length ? output : output[..written];
    }

    /// <summary>
    /// Reject a name that cannot round-trip through the vault.
    /// </summary>
    /// <remarks>
    /// Applied on read as well as on write. Guarding only the writer constrains names this
    /// implementation produced; a vault shared with someone running a modified client can present
    /// anything, and a name carrying a separator would flow onward into an export path.
    /// </remarks>
    private static void AssertUsableName(string name)
    {
        if (name.Length == 0) throw new FormatException_("name must not be empty");
        if (name is "." or ".." || name.Contains('/') || name.Contains('\\'))
        {
            throw new FormatException_($"illegal name: {name}");
        }
        if (name.Contains('\0')) throw new FormatException_("name must not contain a NUL byte");
    }

    /// <summary>Longest plaintext name in UTF-8 bytes for this entry kind.</summary>
    /// <remarks>
    /// storedName = b64u(name || gcmSivTag(16)) || suffix, and unpadded b64u is ceil(n * 4 / 3).
    /// </remarks>
    public static int MaxNameBytes(bool isDirectory) =>
        (MaxStoredNameBytes - (isDirectory ? EncryptedDirSuffix : EncryptedNameSuffix).Length) * 3 / 4
        - GcmTagLength;

    public static string EncryptName(MasterKey key, string dirId, string name, bool isDirectory = false)
    {
        AssertUsableName(name);

        // Bounded rather than shortened. The TypeScript reference used to alias an over-long name to
        // a hash (spec §7.3) without recording the real name anywhere, producing an object no
        // listing recognises — the file was stored and invisible to enumeration, including to
        // vault export. This implementation never had the aliasing and simply handed the backend a
        // name it would reject with something opaque. Both now fail here, saying the same thing.
        var nameBytes = Enc.Utf8(name);
        var limit = MaxNameBytes(isDirectory);
        if (nameBytes.Length > limit)
        {
            throw new FormatException_(
                $"name is too long: {nameBytes.Length} bytes, limit is {limit}. Shorten it and try " +
                "again — the vault stores names encrypted, which makes them longer than you typed.");
        }

        var sealedName = RunAead(
            Siv(key.FilenameKey, FilenameNonce(key.MacKey, dirId), Enc.Utf8(dirId), forEncryption: true),
            nameBytes);
        return Enc.ToB64U(sealedName) + (isDirectory ? EncryptedDirSuffix : EncryptedNameSuffix);
    }

    public static string DecryptName(MasterKey key, string dirId, string storedName)
    {
        var suffix = storedName.EndsWith(EncryptedDirSuffix, StringComparison.Ordinal) ? EncryptedDirSuffix
            : storedName.EndsWith(EncryptedNameSuffix, StringComparison.Ordinal) ? EncryptedNameSuffix
            : throw new FormatException_($"not an encrypted name: {storedName}");

        var body = storedName[..^suffix.Length];
        string name;
        try
        {
            name = Enc.FromUtf8(RunAead(
                Siv(key.FilenameKey, FilenameNonce(key.MacKey, dirId), Enc.Utf8(dirId), forEncryption: false),
                Enc.FromB64U(body)));
        }
        catch (Exception error) when (error is not ObscuraException)
        {
            throw new IntegrityException("filename failed authentication — wrong key or tampered entry");
        }

        // Authenticated is not the same as safe: the tag proves a key holder wrote it, which in a
        // shared vault is not the same as "this code wrote it".
        AssertUsableName(name);
        return name;
    }

    /// <summary>
    /// Physical path of a directory, derived only from its ID.
    ///
    /// The flattening trick: because location depends on the ID rather than the path, folder nesting
    /// and path depth are invisible to the storage provider, and moving a subtree is a metadata-only
    /// operation. The two-character fan-out stops any single physical directory accumulating an
    /// unreasonable number of children.
    /// </summary>
    public static string DirectoryPath(byte[] macKey, string dirId)
    {
        using var hmac = new HMACSHA256(macKey);
        var hash = Enc.ToBase32(hmac.ComputeHash(Enc.Concat(Enc.Utf8("obscura/v1/dir"), Enc.Utf8(dirId))).AsSpan(0, 20));
        return $"d/{hash[..2]}/{hash[2..]}";
    }

    public static string NewDirectoryId() => Enc.ToB64U(RandomBytes(16));
}
