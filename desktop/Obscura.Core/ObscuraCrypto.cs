using System.Security.Cryptography;
using System.Text;
using Org.BouncyCastle.Crypto.Engines;
using Org.BouncyCastle.Crypto.Generators;
using Org.BouncyCastle.Crypto.Modes;
using Org.BouncyCastle.Crypto.Parameters;

namespace Obscura.Core;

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
    /// implementations this is best-effort: the CLR gives no guarantee a copy is not still resident
    /// after a GC, but it removes the obvious window.
    ///
    /// A zeroed key still encrypts. A write that outlived the lock used to store its file under 32 zero
    /// bytes, readable by anyone and missing from the vault, and report success. So every accessor fails
    /// once the key is destroyed, and a write calls <see cref="AssertLive"/> again after its last
    /// encryption, before the object becomes visible (spec section 2).
    /// </summary>
    public sealed class MasterKey
    {
        private readonly byte[] _encKey;
        private readonly byte[] _macKey;
        private readonly byte[] _filenameKey;
        private readonly Lock _gate = new();
        private volatile bool _destroyed;

        public byte[] EncKey => Live(_encKey);
        public byte[] MacKey => Live(_macKey);
        public byte[] FilenameKey => Live(_filenameKey);
        public bool Destroyed => _destroyed;

        /// <summary>Copies <paramref name="raw"/>. The caller still owns it and should zero it.</summary>
        public MasterKey(byte[] raw)
        {
            if (raw.Length != MasterKeyLength)
            {
                throw new ObscuraException($"master key must be {MasterKeyLength} bytes, got {raw.Length}");
            }
            _encKey = raw[..SubkeyLength];
            _macKey = raw[SubkeyLength..MasterKeyLength];
            _filenameKey = HkdfSha256(_encKey, _macKey, "obscura/v1/filename");
        }

        /// <summary>Take over <paramref name="raw"/>: the bytes are zeroed once the key has its own copy.</summary>
        public static MasterKey Take(byte[] raw)
        {
            try
            {
                return new MasterKey(raw);
            }
            finally
            {
                CryptographicOperations.ZeroMemory(raw);
            }
        }

        public static MasterKey Generate() => Take(RandomBytes(MasterKeyLength));

        /// <summary>
        /// The 64-byte serialised form, as a fresh copy. Only ever passed to a wrap operation, and zeroed
        /// by whoever asked for it.
        /// </summary>
        public byte[] Raw
        {
            get
            {
                lock (_gate)
                {
                    if (_destroyed) throw new VaultLockedException();
                    return Enc.Concat(_encKey, _macKey);
                }
            }
        }

        private byte[] Live(byte[] key) => _destroyed ? throw new VaultLockedException() : key;

        /// <summary>
        /// Fail if the key was destroyed at any time before this call.
        ///
        /// The lock is the point. A plain read of the flag could be ordered before the caller's earlier
        /// reads of the key, and miss a zeroing they already saw. Either this runs first, and nothing read
        /// so far was zeroed, or <see cref="Destroy"/> did, and this throws.
        /// </summary>
        public void AssertLive()
        {
            lock (_gate)
            {
                if (_destroyed) throw new VaultLockedException();
            }
        }

        public void Destroy()
        {
            lock (_gate)
            {
                // The flag first. In the other order another thread could still pick up a zeroed key.
                _destroyed = true;
                CryptographicOperations.ZeroMemory(_encKey);
                CryptographicOperations.ZeroMemory(_macKey);
                CryptographicOperations.ZeroMemory(_filenameKey);
            }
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
        var normalized = NormalizedPassword(password);
        try
        {
            return DeriveKekFromPasswordBytes(normalized, salt, memoryKiB, iterations, parallelism);
        }
        finally
        {
            CryptographicOperations.ZeroMemory(normalized);
        }
    }

    /// <summary>
    /// The same, from bytes that are already what the KDF should see.
    ///
    /// For the one case where they are not the normalised form: a vault made by a desktop build before
    /// 0.6, which skipped that step (spec section 4.2).
    /// </summary>
    public static byte[] DeriveKekFromPasswordBytes(byte[] password, byte[] salt, int memoryKiB, int iterations, int parallelism)
    {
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
        generator.GenerateBytes(password, output);
        return output;
    }

    /// <summary>
    /// False when .NET runs without its Unicode tables. <c>Normalize</c> then returns every string
    /// unchanged and raises nothing, which is how a password with a ² in it came to open a vault on one
    /// device and be "wrong" on the next.
    /// </summary>
    private static readonly bool NormalizationWorks = "\u00b2".Normalize(NormalizationForm.FormKC) == "2";

    /// <summary>
    /// The bytes a password is stretched from: NFKC, then UTF-8, on every platform.
    ///
    /// Dropping the first step on one platform means a password typed on the phone does not open the
    /// vault on the desktop, and the failure looks exactly like a wrong password.
    /// </summary>
    public static byte[] NormalizedPassword(string password)
    {
        // Half of a surrogate pair becomes U+FFFD first, as it does in the browser. Normalize refuses it.
        var text = Enc.FromUtf8(Enc.Utf8(password));
        if (!NormalizationWorks && !Ascii.IsValid(text))
        {
            throw new ObscuraException(
                "This computer cannot process accents and symbols in passwords, because the ICU library is missing. " +
                "Install it (libicu on Linux) and start Obscura again.");
        }
        return Enc.Utf8(text.Normalize(NormalizationForm.FormKC));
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
            throw new IntegrityException("That did not open the vault.");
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
        checked((int)Math.Max(1, (plaintextSize + chunkSize - 1) / chunkSize));

    public static long CiphertextSizeOf(long plaintextSize, int chunkSize = DefaultChunkSize) =>
        HeaderLength + plaintextSize + (long)GcmTagLength * ChunkCountFor(plaintextSize, chunkSize);

    /// <summary>
    /// The plaintext size of an object of this many bytes, or null when no plaintext gives that length.
    ///
    /// Lets a listing show sizes from the folder alone. Opening each file for its header would make a sync
    /// tool download every one of them.
    /// </summary>
    public static long? PlaintextSizeOf(long ciphertextSize, int chunkSize)
    {
        var body = ciphertextSize - HeaderLength;
        if (body < GcmTagLength) return null;
        var perChunk = (long)chunkSize + GcmTagLength;
        var size = body - (body + perChunk - 1) / perChunk * GcmTagLength;
        return size >= 0 && CiphertextSizeOf(size, chunkSize) == ciphertextSize ? size : null;
    }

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
        if (bytes.Length < HeaderLength) throw new IntegrityException("This file is incomplete or damaged.");
        if (!CryptographicOperations.FixedTimeEquals(bytes[..8], Magic)) throw new FormatException_("This is not a file from an Obscura vault, or it is damaged.");

        var version = (bytes[8] << 8) | bytes[9];
        // The flags are reserved and zero today. Refusing any other value is what lets a later version use
        // them: a client that ignored them would misread the file instead of saying so.
        if (version != 1 || bytes[10] != 0 || bytes[11] != 0)
        {
            throw new FormatException_("A newer version of Obscura wrote this file. Update Obscura to open it.");
        }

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
            throw new IntegrityException("This file is damaged or belongs to another vault.");
        }

        var plaintextSize = (long)Enc.ReadUInt64Be(payload, SubkeyLength + NonceSeedLength);
        var chunkSize = (int)Enc.ReadUInt32Be(payload, SubkeyLength + NonceSeedLength + 8);
        if (chunkSize <= 0 || chunkSize > 64 * 1024 * 1024) throw new FormatException_("This file is damaged: its chunk size makes no sense.");
        if (plaintextSize < 0 || plaintextSize / chunkSize >= int.MaxValue) throw new FormatException_("This file is damaged: its size makes no sense.");

        return new ContentHeader(
            payload[..SubkeyLength],
            payload[SubkeyLength..(SubkeyLength + NonceSeedLength)],
            plaintextSize,
            chunkSize,
            ChunkCountFor(plaintextSize, chunkSize),
            tag);
    }

    private static void AssertChunkIndex(ContentHeader header, int index)
    {
        if (index < 0 || index >= header.ChunkCount)
        {
            throw new FormatException_($"chunk index {index} out of range (0..{header.ChunkCount - 1})");
        }
    }

    /// <summary>Encrypt one chunk into <paramref name="sealedChunk"/>, which is 16 bytes longer.</summary>
    internal static void SealChunk(AesGcm gcm, ContentHeader header, int index, ReadOnlySpan<byte> plaintext, Span<byte> sealedChunk)
    {
        AssertChunkIndex(header, index);
        gcm.Encrypt(ChunkNonce(header.NonceSeed, index), plaintext, sealedChunk[..plaintext.Length],
            sealedChunk[plaintext.Length..], ChunkAad(header.HeaderTag, index, header.ChunkCount));
    }

    /// <summary>Decrypt one chunk into <paramref name="plaintext"/>, which is 16 bytes shorter.</summary>
    internal static void OpenChunk(AesGcm gcm, ContentHeader header, int index, ReadOnlySpan<byte> sealedChunk, Span<byte> plaintext)
    {
        AssertChunkIndex(header, index);
        if (sealedChunk.Length < GcmTagLength) throw new IntegrityException("This file is incomplete or damaged.");
        try
        {
            gcm.Decrypt(ChunkNonce(header.NonceSeed, index), sealedChunk[..^GcmTagLength], sealedChunk[^GcmTagLength..],
                plaintext, ChunkAad(header.HeaderTag, index, header.ChunkCount));
        }
        catch (CryptographicException)
        {
            // Binding index and chunkCount into the AAD means reordering, truncation, extension, and
            // cross-file transplantation all land here rather than silently producing wrong plaintext.
            throw new IntegrityException("This file is damaged: part of it could not be verified.");
        }
    }

    public static byte[] EncryptChunk(ContentHeader header, int index, ReadOnlySpan<byte> plaintext)
    {
        var sealedChunk = new byte[plaintext.Length + GcmTagLength];
        using var gcm = new AesGcm(header.FileKey, GcmTagLength);
        SealChunk(gcm, header, index, plaintext, sealedChunk);
        return sealedChunk;
    }

    public static byte[] DecryptChunk(ContentHeader header, int index, ReadOnlySpan<byte> sealedChunk)
    {
        var plaintext = new byte[Math.Max(0, sealedChunk.Length - GcmTagLength)];
        using var gcm = new AesGcm(header.FileKey, GcmTagLength);
        OpenChunk(gcm, header, index, sealedChunk, plaintext);
        return plaintext;
    }

    /// <summary>Plaintext bytes in chunk <paramref name="index"/>. Only the last one may be short.</summary>
    internal static int ChunkLength(ContentHeader header, int index) =>
        (int)Math.Min(header.ChunkSize, Math.Max(0, header.PlaintextSize - (long)index * header.ChunkSize));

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
        var output = new byte[CiphertextSizeOf(plaintext.Length, chunkSize)];
        bytes.CopyTo(output, 0);

        using var gcm = new AesGcm(header.FileKey, GcmTagLength);
        var from = 0;
        var to = HeaderLength;
        for (var i = 0; i < header.ChunkCount; i++)
        {
            var take = ChunkLength(header, i);
            SealChunk(gcm, header, i, plaintext.AsSpan(from, take), output.AsSpan(to, take + GcmTagLength));
            from += take;
            to += take + GcmTagLength;
        }
        return output;
    }

    public static byte[] DecryptContent(byte[] encKey, string vaultId, byte[] ciphertext) =>
        DecryptContent(ParseHeader(encKey, vaultId, ciphertext), ciphertext);

    internal static byte[] DecryptContent(ContentHeader header, byte[] ciphertext)
    {
        AssertStoredSize(header, ciphertext.Length);
        var output = new byte[header.PlaintextSize];
        using var gcm = new AesGcm(header.FileKey, GcmTagLength);
        var from = HeaderLength;
        var to = 0;
        for (var i = 0; i < header.ChunkCount; i++)
        {
            var take = ChunkLength(header, i);
            OpenChunk(gcm, header, i, ciphertext.AsSpan(from, take + GcmTagLength), output.AsSpan(to, take));
            from += take + GcmTagLength;
            to += take;
        }
        return output;
    }

    /// <summary>
    /// Compare an object's length with the one its authenticated header implies.
    ///
    /// Says "incomplete" where a missing tail would otherwise surface as a chunk that fails to verify.
    /// </summary>
    internal static void AssertStoredSize(ContentHeader header, long stored)
    {
        var expected = CiphertextSizeOf(header.PlaintextSize, header.ChunkSize);
        if (stored != expected)
        {
            throw new IntegrityException(
                $"This file is incomplete or damaged: {stored} bytes are stored and there should be {expected}.");
        }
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
        if (name.Length == 0) throw new FormatException_("A name must not be empty.");
        if (name is "." or ".." || name.Contains('/') || name.Contains('\\') || name.Contains('\0'))
        {
            throw new FormatException_($"This name cannot be used: {name}");
        }
    }

    /// <summary>Longest plaintext name in UTF-8 bytes for this entry kind.</summary>
    /// <remarks>
    /// storedName = b64u(name || gcmSivTag(16)) || suffix, and unpadded b64u is ceil(n * 4 / 3).
    /// </remarks>
    public static int MaxNameBytes(bool isDirectory) =>
        (MaxStoredNameBytes - (isDirectory ? EncryptedDirSuffix : EncryptedNameSuffix).Length) * 3 / 4
        - GcmTagLength;

    /// <summary>Attempts before <see cref="FreeName"/> gives up. It bounds a broken <c>taken</c>.</summary>
    private const int MaxNameAttempts = 9999;

    /// <summary>
    /// The name to store a file under when <paramref name="wanted"/> may already be in use:
    /// <c>photo.jpg</c>, <c>photo (2).jpg</c>, and so on.
    ///
    /// Replacing the existing file is never the answer. Two cameras both write <c>IMG_0001.jpg</c>, and in a
    /// vault nobody else can read there is no copy to fall back on. Spec section 7.4 fixes the scheme so that
    /// a clash resolves to the same name on every device, and <c>vectors/freename.json</c> pins it.
    /// </summary>
    public static string FreeName(string wanted, Func<string, bool> taken)
    {
        if (!taken(wanted)) return wanted;

        // A leading dot starts a hidden name, not an extension: `.bashrc` becomes `.bashrc (2)`.
        var dot = wanted.LastIndexOf('.');
        var stem = dot > 0 ? wanted[..dot] : wanted;
        var extension = dot > 0 ? wanted[dot..] : "";

        var limit = MaxNameBytes(isDirectory: false);
        if (Encoding.UTF8.GetByteCount(extension) + $" ({MaxNameAttempts})".Length >= limit)
        {
            stem = wanted;
            extension = "";
        }

        for (var n = 2; n <= MaxNameAttempts; n++)
        {
            var tail = $" ({n}){extension}";
            var budget = limit - Encoding.UTF8.GetByteCount(tail);
            // Trimmed by code point, so an emoji is dropped whole rather than cut into a broken half.
            var keep = stem.Length;
            while (Encoding.UTF8.GetByteCount(stem.AsSpan(0, keep)) > budget)
            {
                keep -= keep >= 2 && char.IsSurrogatePair(stem[keep - 2], stem[keep - 1]) ? 2 : 1;
            }
            var candidate = stem[..keep] + tail;
            if (!taken(candidate)) return candidate;
        }
        throw new FormatException_($"There is no free name left for {wanted}.");
    }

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
                $"This name is too long: {nameBytes.Length} bytes, and the limit is {limit}. Shorten it and try again. " +
                "Names are stored encrypted, which makes them longer than you typed.");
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
            : throw new FormatException_($"This is not an encrypted name: {storedName}");

        var body = storedName[..^suffix.Length];
        string name;
        try
        {
            var sealedName = Enc.FromB64U(body);
            // The decoder skips spaces and ignores spare bits, so a second spelling of the same bytes would
            // list as a twin of a file that cannot be reached by its name.
            if (Enc.ToB64U(sealedName) != body) throw new FormatException("not the canonical spelling");
            name = Enc.FromUtf8(RunAead(
                Siv(key.FilenameKey, FilenameNonce(key.MacKey, dirId), Enc.Utf8(dirId), forEncryption: false),
                sealedName));
        }
        catch (Exception error) when (error is not ObscuraException)
        {
            throw new IntegrityException($"This name could not be read: {storedName}");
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
