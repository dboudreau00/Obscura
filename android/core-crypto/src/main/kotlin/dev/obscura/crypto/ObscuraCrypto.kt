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
import java.security.GeneralSecurityException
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
 * emulator. Anything Android-specific (the media index, picked folders) belongs in the `app` module.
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

    /**
     * UTF-8, with half of a surrogate pair written as U+FFFD, as the browser and .NET do. The JDK writes a
     * question mark instead, so one odd name would have been two different files on two devices.
     */
    internal fun utf8(s: String): ByteArray = wellFormed(s).toByteArray(StandardCharsets.UTF_8)

    private fun wellFormed(s: String): String {
        if (s.none { it.isSurrogate() }) return s
        val out = StringBuilder(s.length)
        var i = 0
        while (i < s.length) {
            val c = s[i]
            if (c.isHighSurrogate() && i + 1 < s.length && s[i + 1].isLowSurrogate()) {
                out.append(c).append(s[i + 1])
                i += 2
            } else {
                out.append(if (c.isSurrogate()) '\uFFFD' else c)
                i++
            }
        }
        return out.toString()
    }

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
        opening("This could not be verified. It was changed, or the key is another one.") {
            aesGcmDecrypt(key, nonce, aad, ciphertext)
        }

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
        // Refused before it starts. Once the heap is full, whichever thread asks for the next byte dies, and that is
        // as likely the one drawing the screen as this one.
        if (!hasRoomFor(memoryKiB)) throw NotEnoughMemoryException(memoryKiB)
        val params = Argon2Parameters.Builder(Argon2Parameters.ARGON2_id)
            .withVersion(Argon2Parameters.ARGON2_VERSION_13)
            .withSalt(salt)
            .withMemoryAsKB(memoryKiB)
            .withIterations(iterations)
            .withParallelism(parallelism)
            .build()
        // NFKC normalisation must match the TypeScript side, or a password typed on one platform will not
        // unlock a vault created on the other.
        val normalized = java.text.Normalizer
            .normalize(wellFormed(password), java.text.Normalizer.Form.NFKC)
            .toByteArray(StandardCharsets.UTF_8)
        return try {
            ByteArray(SUBKEY_LEN).also { Argon2BytesGenerator().apply { init(params) }.generateBytes(normalized, it) }
        } catch (_: OutOfMemoryError) {
            // There was room a moment ago. This is an Error and not an Exception, so it went past every handler and
            // closed the app.
            throw NotEnoughMemoryException(memoryKiB)
        } finally {
            normalized.fill(0)
        }
    }

    /** Whether Argon2 with this cost fits, and leaves the app enough to go on. */
    internal fun hasRoomFor(memoryKiB: Int, runtime: Runtime = Runtime.getRuntime()): Boolean {
        // Each block of 1 KiB is an array of its own, with some overhead.
        val needed = memoryKiB * 1024L * 11 / 10 + 16 * 1024 * 1024
        fun free() = runtime.maxMemory() - (runtime.totalMemory() - runtime.freeMemory())
        if (needed <= free()) return true
        // What is no longer used counts as used until someone cleans up.
        runtime.gc()
        return needed <= free()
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

    /**
     * An unlocked vault's root secret. Call [destroy] on lock.
     *
     * A zeroed key still encrypts. A backup that outlived the lock used to store every remaining photo under
     * 32 zero bytes, readable by anyone and missing from the vault, and count it as done. So every accessor
     * fails once the key is destroyed, and a write calls [assertLive] again after its last encryption, before
     * the object becomes visible (spec section 2).
     *
     * Copies [raw]. The caller still owns it and should zero it, or use [take].
     */
    class MasterKey private constructor(private val enc: ByteArray, private val mac: ByteArray) {
        constructor(raw: ByteArray) : this(
            raw.also { require(it.size == MASTER_KEY_LEN) { "master key must be $MASTER_KEY_LEN bytes" } }.copyOfRange(0, SUBKEY_LEN),
            raw.copyOfRange(SUBKEY_LEN, MASTER_KEY_LEN),
        )

        private val names: ByteArray = hkdfSha256(enc, mac, "obscura/v1/filename")
        private val gate = Any()

        @Volatile
        var destroyed: Boolean = false
            private set

        val encKey: ByteArray get() = live(enc)
        val macKey: ByteArray get() = live(mac)
        val filenameKey: ByteArray get() = live(names)

        /** A fresh copy of the 64 bytes, only for a wrap operation. Zeroed by whoever asked for it. */
        val raw: ByteArray get() = synchronized(gate) {
            assertLive()
            concat(enc, mac)
        }

        private fun live(key: ByteArray): ByteArray = if (destroyed) throw VaultLockedException() else key

        /**
         * Fail if the key was destroyed at any time before this call.
         *
         * The lock is the point. A plain read of the flag gives no promise about the caller's earlier reads of
         * the key. Either this runs first, and nothing read so far was zeroed, or [destroy] did, and this throws.
         */
        fun assertLive() = synchronized(gate) {
            if (destroyed) throw VaultLockedException()
        }

        fun destroy() = synchronized(gate) {
            // The flag first. In the other order another thread could still pick up a zeroed key.
            destroyed = true
            enc.fill(0)
            mac.fill(0)
            names.fill(0)
        }

        companion object {
            fun generate(): MasterKey = take(randomBytes(MASTER_KEY_LEN))

            /**
             * What was left of a key after an early version locked the vault: all three subkeys zero, the filename key
             * included, which 64 zero bytes would not give. Only for finding what was stored under it.
             */
            internal fun ofZeros(): MasterKey = MasterKey(ByteArray(SUBKEY_LEN), ByteArray(SUBKEY_LEN)).apply { names.fill(0) }

            /** Take over [raw]: the bytes are zeroed once the key has its own copy. */
            fun take(raw: ByteArray): MasterKey = try {
                MasterKey(raw)
            } finally {
                raw.fill(0)
            }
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
    ): ByteArray {
        val raw = masterKey.raw
        return try {
            aesGcmEncrypt(kek, nonce, wrapAad(vaultId, wrapId, wrapType), raw)
        } finally {
            raw.fill(0)
        }
    }

    fun openMasterKey(
        kek: ByteArray,
        nonce: ByteArray,
        ciphertext: ByteArray,
        vaultId: String,
        wrapId: String,
        wrapType: String,
    ): MasterKey = MasterKey.take(
        // Never say why: a wrong password, a corrupt blob and a wrong vault must look the same to anyone probing.
        opening("That did not open the vault.") { aesGcmDecrypt(kek, nonce, wrapAad(vaultId, wrapId, wrapType), ciphertext) },
    )

    /** Turn the cipher's own exceptions into ours. Each provider has a different one for a bad tag. */
    private inline fun <T> opening(message: String, block: () -> T): T = try {
        block()
    } catch (_: GeneralSecurityException) {
        throw IntegrityException(message)
    }

    // ── Content encryption ───────────────────────────────────────────────────

    class ContentHeader(
        val fileKey: ByteArray,
        val nonceSeed: ByteArray,
        val plaintextSize: Long,
        val chunkSize: Int,
        val headerTag: ByteArray,
    ) {
        val chunkCount: Int = chunkCountFor(plaintextSize, chunkSize)

        /** Plaintext bytes in chunk [index]. Only the last one may be short. */
        fun chunkLength(index: Int): Int =
            minOf(chunkSize.toLong(), maxOf(0L, plaintextSize - index.toLong() * chunkSize)).toInt()
    }

    fun chunkCountFor(plaintextSize: Long, chunkSize: Int): Int =
        maxOf(1L, (plaintextSize + chunkSize - 1) / chunkSize).toInt()

    fun ciphertextSizeOf(plaintextSize: Long, chunkSize: Int = DEFAULT_CHUNK_SIZE): Long =
        HEADER_LEN + plaintextSize + GCM_TAG_LEN.toLong() * chunkCountFor(plaintextSize, chunkSize)

    /**
     * The plaintext size of an object of this many bytes, or null when no plaintext gives that length.
     *
     * Lets a listing show sizes from the folder alone. Opening each file for its header would make a sync tool
     * download every one of them.
     */
    fun plaintextSizeOf(ciphertextSize: Long, chunkSize: Int): Long? {
        val body = ciphertextSize - HEADER_LEN
        if (body < GCM_TAG_LEN) return null
        val perChunk = chunkSize.toLong() + GCM_TAG_LEN
        val size = body - (body + perChunk - 1) / perChunk * GCM_TAG_LEN
        return size.takeIf { it >= 0 && ciphertextSizeOf(it, chunkSize) == ciphertextSize }
    }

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
        if (bytes.size < HEADER_LEN) throw IntegrityException("This file is incomplete or damaged.")
        if (!bytes.copyOfRange(0, 8).contentEquals(MAGIC)) {
            throw FormatException("This is not a file from an Obscura vault, or it is damaged.")
        }
        val version = ((bytes[8].toInt() and 0xff) shl 8) or (bytes[9].toInt() and 0xff)
        // The flags are reserved and zero today. Refusing any other value is what lets a later version use
        // them: a client that ignored them would misread the file instead of saying so.
        if (version != FORMAT_VERSION || bytes[10] != 0.toByte() || bytes[11] != 0.toByte()) {
            throw FormatException("A newer version of Obscura wrote this file. Update Obscura to open it.")
        }

        val headerNonce = bytes.copyOfRange(12, 12 + GCM_NONCE_LEN)
        val hdrCipher = bytes.copyOfRange(24, HEADER_LEN)
        val payload = opening("This file is damaged or belongs to another vault.") {
            aesGcmDecrypt(encKey, headerNonce, headerAad(vaultId), hdrCipher)
        }

        val buffer = ByteBuffer.wrap(payload)
        val fileKey = ByteArray(SUBKEY_LEN).also { buffer.get(it) }
        val nonceSeed = ByteArray(NONCE_SEED_LEN).also { buffer.get(it) }
        val plaintextSize = buffer.long
        val chunkSize = buffer.int
        if (chunkSize <= 0 || chunkSize > 64 * 1024 * 1024) {
            throw FormatException("This file is damaged: its chunk size makes no sense.")
        }
        if (plaintextSize < 0 || plaintextSize / chunkSize >= Int.MAX_VALUE) {
            throw FormatException("This file is damaged: its size makes no sense.")
        }

        return ContentHeader(
            fileKey = fileKey,
            nonceSeed = nonceSeed,
            plaintextSize = plaintextSize,
            chunkSize = chunkSize,
            headerTag = hdrCipher.copyOfRange(hdrCipher.size - GCM_TAG_LEN, hdrCipher.size),
        )
    }

    /**
     * Seals and opens the chunks of one file, in buffers the caller owns.
     *
     * One cipher object for the whole file, and nothing allocated per chunk: a long video has thousands of
     * them, and on a phone the garbage alone would keep the collector busy.
     */
    internal class ChunkCipher(private val header: ContentHeader) {
        private val key = SecretKeySpec(header.fileKey, "AES")
        private val cipher = Cipher.getInstance("AES/GCM/NoPadding")

        private fun init(mode: Int, index: Int) {
            require(index in 0 until header.chunkCount) { "chunk index $index out of range (0..${header.chunkCount - 1})" }
            cipher.init(mode, key, GCMParameterSpec(GCM_TAG_LEN * 8, chunkNonce(header.nonceSeed, index)))
            cipher.updateAAD(chunkAad(header.headerTag, index, header.chunkCount))
        }

        /** Encrypt [length] bytes of [input] into [output], which gets 16 bytes more. Returns how many. */
        fun seal(index: Int, input: ByteArray, from: Int, length: Int, output: ByteArray, to: Int): Int {
            init(Cipher.ENCRYPT_MODE, index)
            return cipher.doFinal(input, from, length, output, to)
        }

        /** Decrypt [length] bytes of [input] into [output], which gets 16 bytes fewer. Returns how many. */
        fun open(index: Int, input: ByteArray, from: Int, length: Int, output: ByteArray, to: Int): Int {
            init(Cipher.DECRYPT_MODE, index)
            // Binding index and chunkCount into the AAD means reordering, truncation, extension and transplants
            // from another file all fail here rather than silently producing wrong plaintext.
            return opening("This file is damaged: part of it could not be verified.") {
                cipher.doFinal(input, from, length, output, to)
            }
        }
    }

    fun encryptChunk(header: ContentHeader, index: Int, plaintext: ByteArray): ByteArray =
        ByteArray(plaintext.size + GCM_TAG_LEN).also {
            ChunkCipher(header).seal(index, plaintext, 0, plaintext.size, it, 0)
        }

    fun decryptChunk(header: ContentHeader, index: Int, ciphertext: ByteArray): ByteArray {
        if (ciphertext.size < GCM_TAG_LEN) throw IntegrityException("This file is incomplete or damaged.")
        return ByteArray(ciphertext.size - GCM_TAG_LEN).also {
            ChunkCipher(header).open(index, ciphertext, 0, ciphertext.size, it, 0)
        }
    }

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
        val out = headerBytes.copyOf(ciphertextSizeOf(plaintext.size.toLong(), chunkSize).toInt())
        val cipher = ChunkCipher(header)
        var from = 0
        var to = HEADER_LEN
        for (i in 0 until header.chunkCount) {
            val take = header.chunkLength(i)
            to += cipher.seal(i, plaintext, from, take, out, to)
            from += take
        }
        return out
    }

    fun decryptContent(encKey: ByteArray, vaultId: String, ciphertext: ByteArray): ByteArray =
        decryptContent(parseHeader(encKey, vaultId, ciphertext), ciphertext)

    internal fun decryptContent(header: ContentHeader, ciphertext: ByteArray): ByteArray {
        assertStoredSize(header, ciphertext.size.toLong())
        val out = ByteArray(header.plaintextSize.toInt())
        val cipher = ChunkCipher(header)
        var from = HEADER_LEN
        var to = 0
        for (i in 0 until header.chunkCount) {
            val take = header.chunkLength(i) + GCM_TAG_LEN
            to += cipher.open(i, ciphertext, from, take, out, to)
            from += take
        }
        return out
    }

    /**
     * Compare an object's length with the one its authenticated header implies.
     *
     * Says "incomplete" where a missing tail would otherwise surface as a chunk that fails to verify.
     */
    internal fun assertStoredSize(header: ContentHeader, stored: Long) {
        val expected = ciphertextSizeOf(header.plaintextSize, header.chunkSize)
        if (stored != expected) {
            throw IntegrityException(
                "This file is incomplete or damaged: $stored bytes are stored and there should be $expected.",
            )
        }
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
        if (name.isEmpty()) throw FormatException("A name must not be empty.")
        if (name == "." || name == ".." || name.any { it == '/' || it == '\\' || it == '\u0000' }) {
            throw FormatException("This name cannot be used: $name")
        }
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

    /** Attempts before [freeName] gives up. It bounds a broken `taken`. */
    private const val MAX_NAME_ATTEMPTS = 9999

    /**
     * The name to store a file under when [wanted] may already be in use: `photo.jpg`, `photo (2).jpg`, and so on.
     *
     * Replacing the existing file is never the answer. Two cameras both write `IMG_0001.jpg`, and in a vault
     * nobody else can read there is no copy to fall back on. Spec section 7.4 fixes the scheme so that a clash
     * resolves to the same name on every device, and `vectors/freename.json` pins it.
     */
    fun freeName(wanted: String, taken: (String) -> Boolean): String {
        if (!taken(wanted)) return wanted

        // A leading dot starts a hidden name, not an extension: `.bashrc` becomes `.bashrc (2)`.
        val dot = wanted.lastIndexOf('.')
        var stem = if (dot > 0) wanted.substring(0, dot) else wanted
        var extension = if (dot > 0) wanted.substring(dot) else ""

        val limit = maxNameBytes(isDirectory = false)
        if (utf8(extension).size + " ($MAX_NAME_ATTEMPTS)".length >= limit) {
            stem = wanted
            extension = ""
        }

        for (n in 2..MAX_NAME_ATTEMPTS) {
            val tail = " ($n)$extension"
            val budget = limit - utf8(tail).size
            // Trimmed by code point, so an emoji is dropped whole rather than cut into a broken half.
            var keep = stem.length
            while (utf8(stem.substring(0, keep)).size > budget) keep = stem.offsetByCodePoints(keep, -1)
            val candidate = stem.substring(0, keep) + tail
            if (!taken(candidate)) return candidate
        }
        throw FormatException("There is no free name left for $wanted.")
    }

    /** Whether [name] is [wanted] or what a name clash made of it, such as `IMG_0001 (2).jpg`. */
    internal fun isVariant(name: String, wanted: String): Boolean {
        if (name == wanted) return true
        val dot = wanted.lastIndexOf('.').takeIf { it > 0 } ?: wanted.length
        return name.startsWith(wanted.take(dot)) && name.endsWith(wanted.drop(dot)) &&
            Regex(""" \(\d+\)""").matches(name.substring(dot, maxOf(dot, name.length - (wanted.length - dot))))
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
        if (nameBytes.size > limit) {
            throw FormatException(
                "This name is too long: ${nameBytes.size} bytes, and the limit is $limit. Shorten it and try again. " +
                    "Names are stored encrypted, which makes them longer than you typed.",
            )
        }

        val sealed = gcmSiv(true, key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId), nameBytes)
        return toB64u(sealed) + if (isDirectory) ENCRYPTED_DIR_SUFFIX else ENCRYPTED_NAME_SUFFIX
    }

    fun decryptName(key: MasterKey, dirId: String, storedName: String): String {
        val suffix = when {
            storedName.endsWith(ENCRYPTED_DIR_SUFFIX) -> ENCRYPTED_DIR_SUFFIX
            storedName.endsWith(ENCRYPTED_NAME_SUFFIX) -> ENCRYPTED_NAME_SUFFIX
            else -> throw FormatException("This is not an encrypted name: $storedName")
        }
        val body = storedName.dropLast(suffix.length)
        val name = try {
            val sealed = fromB64u(body)
            // The decoder ignores spare bits in the last character, so a second spelling of the same bytes would
            // list as a twin of a file that cannot be reached by its name.
            if (toB64u(sealed) != body) throw IllegalArgumentException("not the canonical spelling")
            String(
                gcmSiv(false, key.filenameKey, filenameNonce(key.macKey, dirId), utf8(dirId), sealed),
                StandardCharsets.UTF_8,
            )
        } catch (error: ObscuraException) {
            throw error
        } catch (_: Exception) {
            // Not base64url, too short, or a tag that does not fit. BouncyCastle and the decoder each have
            // exceptions of their own for these.
            throw IntegrityException("This name could not be read: $storedName")
        }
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
