package dev.obscura.crypto

import org.bouncycastle.crypto.digests.SHA256Digest
import org.bouncycastle.crypto.engines.AESEngine
import org.bouncycastle.crypto.generators.Argon2BytesGenerator
import org.bouncycastle.crypto.generators.HKDFBytesGenerator
import org.bouncycastle.crypto.modes.GCMSIVBlockCipher
import org.bouncycastle.crypto.params.AEADParameters
import org.bouncycastle.crypto.params.Argon2Parameters
import org.bouncycastle.crypto.params.HKDFParameters
import org.bouncycastle.crypto.params.KeyParameter
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.Mac
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * OBSCURA-1 vault format — Kotlin implementation.
 *
 * This file is the Android counterpart to `packages/crypto-core` and MUST agree with it byte for
 * byte. The shared vectors in `packages/crypto-core/vectors/` are the contract; `VectorTest.kt`
 * enforces it. A mismatch means a vault written on the phone will not open on the web.
 *
 * Deliberately free of Android dependencies so it runs under plain JUnit/JVM in CI without an
 * emulator. Anything Android-specific (Keystore, biometrics) belongs in the `app` module.
 *
 * Normative spec: docs/CRYPTO-SPEC.md
 */
object ObscuraCrypto {

    // ── Constants (must match types.ts) ──────────────────────────────────────
    val MAGIC = byteArrayOf(0x4f, 0x42, 0x53, 0x43, 0x55, 0x52, 0x41, 0x31) // "OBSCURA1"
    const val FORMAT_VERSION = 1
    const val MASTER_KEY_LEN = 64
    const val SUBKEY_LEN = 32
    const val GCM_NONCE_LEN = 12
    const val GCM_TAG_LEN = 16
    const val NONCE_SEED_LEN = 8
    const val HEADER_LEN = 92
    const val DEFAULT_CHUNK_SIZE = 262144
    const val ENCRYPTED_NAME_SUFFIX = ".obs"
    const val ENCRYPTED_DIR_SUFFIX = ".obsd"

    /** Longest stored object name any backend here accepts; Drive allows 255 UTF-8 bytes. */
    const val MAX_STORED_NAME_BYTES = 250

    private const val HDR_PAYLOAD_LEN = 52
    private val secureRandom = SecureRandom()

    // ── Primitives ───────────────────────────────────────────────────────────

    fun randomBytes(length: Int): ByteArray = ByteArray(length).also(secureRandom::nextBytes)

    private fun utf8(s: String): ByteArray = s.toByteArray(StandardCharsets.UTF_8)

    private fun concat(vararg parts: ByteArray): ByteArray {
        val out = ByteArray(parts.sumOf { it.size })
        var offset = 0
        for (part in parts) {
            part.copyInto(out, offset)
            offset += part.size
        }
        return out
    }

    private fun uint16BE(value: Int): ByteArray =
        byteArrayOf(((value shr 8) and 0xff).toByte(), (value and 0xff).toByte())

    private fun uint32BE(value: Int): ByteArray =
        ByteBuffer.allocate(4).putInt(value).array()

    private fun uint64BE(value: Long): ByteArray =
        ByteBuffer.allocate(8).putLong(value).array()

    fun toHex(bytes: ByteArray): String =
        bytes.joinToString("") { "%02x".format(it) }

    fun fromHex(hex: String): ByteArray =
        ByteArray(hex.length / 2) { hex.substring(it * 2, it * 2 + 2).toInt(16).toByte() }

    fun toB64u(bytes: ByteArray): String =
        Base64.getUrlEncoder().withoutPadding().encodeToString(bytes)

    fun fromB64u(s: String): ByteArray = Base64.getUrlDecoder().decode(s)

    private const val B32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567"

    fun toBase32(bytes: ByteArray): String {
        val sb = StringBuilder()
        var bits = 0
        var value = 0
        for (b in bytes) {
            value = (value shl 8) or (b.toInt() and 0xff)
            bits += 8
            while (bits >= 5) {
                sb.append(B32_ALPHABET[(value ushr (bits - 5)) and 31])
                bits -= 5
            }
        }
        if (bits > 0) sb.append(B32_ALPHABET[(value shl (5 - bits)) and 31])
        return sb.toString()
    }

    private fun hmacSha256(key: ByteArray, message: ByteArray): ByteArray =
        Mac.getInstance("HmacSHA256").run {
            init(SecretKeySpec(key, "HmacSHA256"))
            doFinal(message)
        }

    private fun aesGcmEncrypt(key: ByteArray, nonce: ByteArray, aad: ByteArray, plaintext: ByteArray): ByteArray =
        Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.ENCRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_LEN * 8, nonce))
            updateAAD(aad)
            doFinal(plaintext)
        }

    private fun aesGcmDecrypt(key: ByteArray, nonce: ByteArray, aad: ByteArray, ciphertext: ByteArray): ByteArray =
        Cipher.getInstance("AES/GCM/NoPadding").run {
            init(Cipher.DECRYPT_MODE, SecretKeySpec(key, "AES"), GCMParameterSpec(GCM_TAG_LEN * 8, nonce))
            updateAAD(aad)
            doFinal(ciphertext)
        }

    /**
     * AES-256-GCM for callers outside the content path.
     *
     * Exposed for the sealed key backup, which encrypts a whole manifest rather than a vault
     * object. Kept as thin named wrappers so the AAD is always an explicit argument — a GCM helper
     * with a defaulted or optional AAD is how context binding quietly goes missing.
     */
    fun aesGcmSeal(key: ByteArray, nonce: ByteArray, plaintext: ByteArray, aad: ByteArray): ByteArray =
        aesGcmEncrypt(key, nonce, aad, plaintext)

    fun aesGcmOpen(key: ByteArray, nonce: ByteArray, ciphertext: ByteArray, aad: ByteArray): ByteArray =
        aesGcmDecrypt(key, nonce, aad, ciphertext)

    /**
     * AES-256-GCM-SIV (RFC 8452) via BouncyCastle.
     *
     * The JCA has no GCM-SIV provider, and GCM-SIV is required rather than optional here: filename
     * encryption must be deterministic for lookup to work, which would be a nonce-reuse disaster
     * with ordinary GCM.
     */
    private fun gcmSiv(
        encrypt: Boolean,
        key: ByteArray,
        nonce: ByteArray,
        aad: ByteArray,
        input: ByteArray,
    ): ByteArray {
        val cipher = GCMSIVBlockCipher(AESEngine.newInstance())
        cipher.init(encrypt, AEADParameters(KeyParameter(key), GCM_TAG_LEN * 8, nonce, aad))
        val out = ByteArray(cipher.getOutputSize(input.size))
        val written = cipher.processBytes(input, 0, input.size, out, 0)
        val total = written + cipher.doFinal(out, written)
        return out.copyOf(total)
    }

    // ── KDF ──────────────────────────────────────────────────────────────────

    /** Argon2id. `memoryKiB` matches the `m` recorded in the key wrap. */
    fun deriveKekFromPassword(
        password: String,
        salt: ByteArray,
        memoryKiB: Int,
        iterations: Int,
        parallelism: Int,
    ): ByteArray {
        val params = Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
            .withVersion(Argon2Parameters.ARGON2_VERSION_13)
            .withSalt(salt)
            .withMemoryAsKB(memoryKiB)
            .withIterations(iterations)
            .withParallelism(parallelism)
            .build()
        val generator = Argon2BytesGenerator().apply { init(params) }
        return ByteArray(SUBKEY_LEN).also {
            // NFKC normalisation must match the TypeScript side, or a password typed on one
            // platform will not unlock a vault created on the other.
            generator.generateBytes(
                java.text.Normalizer.normalize(password, java.text.Normalizer.Form.NFKC)
                    .toByteArray(StandardCharsets.UTF_8),
                it,
            )
        }
    }

    fun hkdfSha256(ikm: ByteArray, salt: ByteArray, info: String, length: Int = SUBKEY_LEN): ByteArray {
        val generator = HKDFBytesGenerator(SHA256Digest())
        generator.init(HKDFParameters(ikm, salt, utf8(info)))
        return ByteArray(length).also { generator.generateBytes(it, 0, length) }
    }

    fun deriveKekFromRecovery(recoverySecret: ByteArray, salt: ByteArray): ByteArray =
        hkdfSha256(recoverySecret, salt, "obscura/v1/recovery")

    fun deriveKekFromPrf(prfOutput: ByteArray, salt: ByteArray): ByteArray =
        hkdfSha256(prfOutput, salt, "obscura/v1/passkey")

    // ── Master key ───────────────────────────────────────────────────────────

    /** An unlocked vault's root secret. Call [destroy] on lock. */
    class MasterKey(raw: ByteArray) {
        init {
            require(raw.size == MASTER_KEY_LEN) { "master key must be $MASTER_KEY_LEN bytes" }
        }

        val encKey: ByteArray = raw.copyOfRange(0, SUBKEY_LEN)
        val macKey: ByteArray = raw.copyOfRange(SUBKEY_LEN, MASTER_KEY_LEN)
        val filenameKey: ByteArray = hkdfSha256(encKey, macKey, "obscura/v1/filename")

        val raw: ByteArray get() = concat(encKey, macKey)

        fun destroy() {
            encKey.fill(0); macKey.fill(0); filenameKey.fill(0)
        }

        companion object {
            fun generate(): MasterKey = MasterKey(randomBytes(MASTER_KEY_LEN))
        }
    }

    fun wrapAad(vaultId: String, wrapId: String, wrapType: String): ByteArray =
        utf8("obscura/v1/wrap|$vaultId|$wrapId|$wrapType")

    fun sealMasterKey(
        masterKey: MasterKey,
        kek: ByteArray,
        nonce: ByteArray,
        vaultId: String,
        wrapId: String,
        wrapType: String,
    ): ByteArray = aesGcmEncrypt(kek, nonce, wrapAad(vaultId, wrapId, wrapType), masterKey.raw)

    fun openMasterKey(
        kek: ByteArray,
        nonce: ByteArray,
        ciphertext: ByteArray,
        vaultId: String,
        wrapId: String,
        wrapType: String,
    ): MasterKey = MasterKey(aesGcmDecrypt(kek, nonce, wrapAad(vaultId, wrapId, wrapType), ciphertext))

    // ── Content encryption ───────────────────────────────────────────────────

    class ContentHeader(
        val fileKey: ByteArray,
        val nonceSeed: ByteArray,
        val plaintextSize: Long,
        val chunkSize: Int,
        val headerTag: ByteArray,
    ) {
        val chunkCount: Int = chunkCountFor(plaintextSize, chunkSize)
    }

    fun chunkCountFor(plaintextSize: Long, chunkSize: Int): Int =
        maxOf(1L, (plaintextSize + chunkSize - 1) / chunkSize).toInt()

    fun ciphertextSizeOf(plaintextSize: Long, chunkSize: Int = DEFAULT_CHUNK_SIZE): Long =
        HEADER_LEN + plaintextSize + GCM_TAG_LEN.toLong() * chunkCountFor(plaintextSize, chunkSize)

    private fun headerAad(vaultId: String): ByteArray =
        concat(MAGIC, uint16BE(1), uint16BE(0), utf8(vaultId))

    private fun chunkNonce(nonceSeed: ByteArray, index: Int): ByteArray =
        concat(nonceSeed, uint32BE(index))

    private fun chunkAad(headerTag: ByteArray, index: Int, chunkCount: Int): ByteArray =
        concat(headerTag, uint32BE(index), uint32BE(chunkCount))

    /** Build a file header. Pass [fileKey]/[nonceSeed]/[headerNonce] only for test vectors. */
    fun buildHeader(
        encKey: ByteArray,
        vaultId: String,
        plaintextSize: Long,
        chunkSize: Int = DEFAULT_CHUNK_SIZE,
        fileKey: ByteArray = randomBytes(SUBKEY_LEN),
        nonceSeed: ByteArray = randomBytes(NONCE_SEED_LEN),
        headerNonce: ByteArray = randomBytes(GCM_NONCE_LEN),
    ): Pair<ByteArray, ContentHeader> {
        val payload = concat(fileKey, nonceSeed, uint64BE(plaintextSize), uint32BE(chunkSize))
        check(payload.size == HDR_PAYLOAD_LEN) { "header payload length mismatch" }

        val hdrCipher = aesGcmEncrypt(encKey, headerNonce, headerAad(vaultId), payload)
        val bytes = concat(MAGIC, uint16BE(1), uint16BE(0), headerNonce, hdrCipher)
        check(bytes.size == HEADER_LEN) { "header length mismatch" }

        val header = ContentHeader(
            fileKey = fileKey,
            nonceSeed = nonceSeed,
            plaintextSize = plaintextSize,
            chunkSize = chunkSize,
            headerTag = hdrCipher.copyOfRange(hdrCipher.size - GCM_TAG_LEN, hdrCipher.size),
        )
        return bytes to header
    }

    fun parseHeader(encKey: ByteArray, vaultId: String, bytes: ByteArray): ContentHeader {
        require(bytes.size >= HEADER_LEN) { "truncated header" }
        require(bytes.copyOfRange(0, 8).contentEquals(MAGIC)) { "not an OBSCURA-1 file" }
        val version = ((bytes[8].toInt() and 0xff) shl 8) or (bytes[9].toInt() and 0xff)
        require(version == FORMAT_VERSION) { "unsupported format version $version" }

        val headerNonce = bytes.copyOfRange(12, 12 + GCM_NONCE_LEN)
        val hdrCipher = bytes.copyOfRange(24, HEADER_LEN)
        val payload = aesGcmDecrypt(encKey, headerNonce, headerAad(vaultId), hdrCipher)

        val buffer = ByteBuffer.wrap(payload)
        val fileKey = ByteArray(SUBKEY_LEN).also { buffer.get(it) }
        val nonceSeed = ByteArray(NONCE_SEED_LEN).also { buffer.get(it) }
        val plaintextSize = buffer.long
        val chunkSize = buffer.int

        return ContentHeader(
            fileKey = fileKey,
            nonceSeed = nonceSeed,
            plaintextSize = plaintextSize,
            chunkSize = chunkSize,
            headerTag = hdrCipher.copyOfRange(hdrCipher.size - GCM_TAG_LEN, hdrCipher.size),
        )
    }

    fun encryptChunk(header: ContentHeader, index: Int, plaintext: ByteArray): ByteArray =
        aesGcmEncrypt(
            header.fileKey,
            chunkNonce(header.nonceSeed, index),
            chunkAad(header.headerTag, index, header.chunkCount),
            plaintext,
        )

    fun decryptChunk(header: ContentHeader, index: Int, ciphertext: ByteArray): ByteArray =
        aesGcmDecrypt(
            header.fileKey,
            chunkNonce(header.nonceSeed, index),
            chunkAad(header.headerTag, index, header.chunkCount),
            ciphertext,
        )

    fun encryptContent(
        encKey: ByteArray,
        vaultId: String,
        plaintext: ByteArray,
        chunkSize: Int = DEFAULT_CHUNK_SIZE,
        fileKey: ByteArray = randomBytes(SUBKEY_LEN),
        nonceSeed: ByteArray = randomBytes(NONCE_SEED_LEN),
        headerNonce: ByteArray = randomBytes(GCM_NONCE_LEN),
    ): ByteArray {
        val (headerBytes, header) = buildHeader(
            encKey, vaultId, plaintext.size.toLong(), chunkSize, fileKey, nonceSeed, headerNonce,
        )
        val parts = mutableListOf(headerBytes)
        for (i in 0 until header.chunkCount) {
            val from = i * chunkSize
            val to = minOf(from + chunkSize, plaintext.size)
            parts += encryptChunk(header, i, plaintext.copyOfRange(from, maxOf(from, to)))
        }
        return concat(*parts.toTypedArray())
    }

    fun decryptContent(encKey: ByteArray, vaultId: String, ciphertext: ByteArray): ByteArray {
        val header = parseHeader(encKey, vaultId, ciphertext)
        val expected = ciphertextSizeOf(header.plaintextSize, header.chunkSize)
        require(ciphertext.size.toLong() == expected) {
            "ciphertext length ${ciphertext.size} does not match the authenticated size $expected"
        }
        val parts = mutableListOf<ByteArray>()
        var offset = HEADER_LEN
        for (i in 0 until header.chunkCount) {
            val remaining = header.plaintextSize - i.toLong() * header.chunkSize
            val take = minOf(header.chunkSize.toLong(), maxOf(0L, remaining)).toInt() + GCM_TAG_LEN
            parts += decryptChunk(header, i, ciphertext.copyOfRange(offset, offset + take))
            offset += take
        }
        return concat(*parts.toTypedArray())
    }

    // ── Filenames and directories ────────────────────────────────────────────

    private fun filenameNonce(macKey: ByteArray, dirId: String): ByteArray =
        hmacSha256(macKey, concat(utf8("obscura/v1/fnonce"), utf8(dirId))).copyOf(GCM_NONCE_LEN)

    /**
     * Reject a name that cannot round-trip through the vault.
     *
     * Applied on read as well as on write. Guarding only the writer constrains names this
     * implementation produced; a vault shared with someone running a modified client can present
     * anything, and a name carrying a separator would flow onward into an export path.
     */
    private fun assertUsableName(name: String) {
        require(name.isNotEmpty()) { "name must not be empty" }
        require(name != "." && name != ".." && !name.contains('/') && !name.contains('\\')) {
            "illegal name: $name"
        }
        require(!name.contains('\u0000')) { "name must not contain a NUL byte" }
    }

    /**
     * Longest plaintext name in UTF-8 bytes for this entry kind.
     *
     * storedName = b64u(name || gcmSivTag(16)) || suffix, and unpadded b64u is ceil(n * 4 / 3).
     */
    fun maxNameBytes(isDirectory: Boolean): Int {
        val overhead = (if (isDirectory) ENCRYPTED_DIR_SUFFIX else ENCRYPTED_NAME_SUFFIX).length
        return (MAX_STORED_NAME_BYTES - overhead) * 3 / 4 - GCM_TAG_LEN
    }

    fun encryptName(key: MasterKey, dirId: String, name: String, isDirectory: Boolean = false): String {
        assertUsableName(name)

        // Bounded rather than shortened. The TypeScript reference used to alias an over-long name to
        // a hash (spec §7.3) without recording the real name anywhere, producing an object no
        // listing could recognise — the file was stored and invisible. This implementation never had
        // the aliasing, so it simply produced a name the backend would reject with something opaque.
        // Both now fail here, in the same place, saying the same thing.
        val nameBytes = utf8(name)
        val limit = maxNameBytes(isDirectory)
        require(nameBytes.size <= limit) {
            "name is too long: ${nameBytes.size} bytes, limit is $limit. Shorten it and try again — " +
                "the vault stores names encrypted, which makes them longer than you typed."
        }

        val sealed = gcmSiv(true, key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId), nameBytes)
        return toB64u(sealed) + if (isDirectory) ENCRYPTED_DIR_SUFFIX else ENCRYPTED_NAME_SUFFIX
    }

    fun decryptName(key: MasterKey, dirId: String, storedName: String): String {
        val suffix = when {
            storedName.endsWith(ENCRYPTED_DIR_SUFFIX) -> ENCRYPTED_DIR_SUFFIX
            storedName.endsWith(ENCRYPTED_NAME_SUFFIX) -> ENCRYPTED_NAME_SUFFIX
            else -> throw IllegalArgumentException("not an encrypted name: $storedName")
        }
        val body = fromB64u(storedName.dropLast(suffix.length))
        val plain = gcmSiv(false, key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId), body)
        val name = String(plain, StandardCharsets.UTF_8)
        // Authenticated is not the same as safe: the tag proves a key holder wrote it, which in a
        // shared vault is not the same as "this code wrote it".
        assertUsableName(name)
        return name
    }

    fun directoryPath(macKey: ByteArray, dirId: String): String {
        val hash = toBase32(hmacSha256(macKey, concat(utf8("obscura/v1/dir"), utf8(dirId))).copyOf(20))
        return "d/${hash.substring(0, 2)}/${hash.substring(2)}"
    }
}
