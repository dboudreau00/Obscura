package dev.obscura.crypto

import java.nio.charset.StandardCharsets

/**
 * High-level vault operations — the Kotlin counterpart of `Vault` in packages/crypto-core.
 *
 * Everything below this is format detail; everything above it is UI. It lives in `:core-crypto`
 * rather than in `:app` for one reason: this is where the cross-platform bugs are. A path-resolution
 * or directory-marker mismatch between the two implementations does not fail loudly — it produces a
 * vault the phone writes and the browser cannot list, which is only discovered by a user who has
 * already trusted it with their photos. Keeping it here makes it testable on the JVM against the
 * same fixtures the TypeScript side produces.
 */
class ObscuraVault(
    val manifest: VaultManifest,
    private val masterKey: ObscuraCrypto.MasterKey,
    /**
     * Exposed so a key backup can embed the manifest's *raw* bytes rather than a re-serialisation
     * of the parsed object, which would drop the fields this parser ignores. Read-only by
     * convention: nothing outside this class writes vault objects through it.
     */
    val backend: StorageBackend,
) {
    val vaultId: String get() = manifest.vaultId
    val chunkSize: Int get() = manifest.chunkSize

    data class Entry(val name: String, val storedName: String, val isDirectory: Boolean)

    /** A freshly created vault, plus the one-time recovery secret. */
    data class CreateResult(val vault: ObscuraVault, val recoveryCode: ByteArray) {
        // ByteArray in a data class gives reference equality from the generated methods, which is
        // misleading. Overridden so `==` compares the secret rather than the object identity.
        override fun equals(other: Any?): Boolean =
            this === other ||
                (other is CreateResult && vault === other.vault && recoveryCode.contentEquals(other.recoveryCode))

        override fun hashCode(): Int = 31 * System.identityHashCode(vault) + recoveryCode.contentHashCode()
    }

    /** Argon2id cost profiles. Recorded per wrap, so a phone-created vault still opens on the web. */
    data class Argon2Profile(val memoryKiB: Int, val iterations: Int, val parallelism: Int) {
        companion object {
            /** Desktop/web default: 64 MiB. */
            val DEFAULT = Argon2Profile(65536, 3, 1)

            /**
             * Reduced profile for phones: 32 MiB, more iterations.
             *
             * 64 MiB of Argon2 on a mid-range handset is seconds of jank and a real OOM risk on the
             * low end. Trading memory for iterations keeps the cost comparable. Never *downgrade* an
             * existing wrap to this — that would silently weaken a vault the user already has.
             */
            val MOBILE = Argon2Profile(32768, 4, 1)
        }
    }

    companion object {
        const val ROOT_DIR_ID = ""
        const val FORMAT_VERSION = 1

        /**
         * Create a vault and leave it unlocked.
         *
         * Always writes both a password wrap and a recovery wrap. The spec requires both because a
         * vault with a single unlock path is one forgotten password away from total loss, and there
         * is no reset — nobody else can read it.
         *
         * The returned recovery secret is shown once and never recoverable.
         */
        fun create(
            backend: StorageBackend,
            password: String,
            profile: Argon2Profile = Argon2Profile.MOBILE,
            chunkSize: Int = ObscuraCrypto.DEFAULT_CHUNK_SIZE,
        ): CreateResult {
            val vaultId = "vlt_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}"
            val masterKey = ObscuraCrypto.MasterKey.generate()

            val passwordSalt = ObscuraCrypto.randomBytes(32)
            val passwordWrapId = "wrp_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}"
            val passwordNonce = ObscuraCrypto.randomBytes(ObscuraCrypto.GCM_NONCE_LEN)
            val passwordKek = ObscuraCrypto.deriveKekFromPassword(
                password, passwordSalt, profile.memoryKiB, profile.iterations, profile.parallelism,
            )
            val passwordCiphertext = try {
                ObscuraCrypto.sealMasterKey(
                    masterKey, passwordKek, passwordNonce, vaultId, passwordWrapId, "password",
                )
            } finally {
                passwordKek.fill(0)
            }

            val recoverySecret = ObscuraCrypto.randomBytes(32)
            val recoverySalt = ObscuraCrypto.randomBytes(32)
            val recoveryWrapId = "wrp_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}"
            val recoveryNonce = ObscuraCrypto.randomBytes(ObscuraCrypto.GCM_NONCE_LEN)
            val recoveryKek = ObscuraCrypto.deriveKekFromRecovery(recoverySecret, recoverySalt)
            val recoveryCiphertext = try {
                ObscuraCrypto.sealMasterKey(
                    masterKey, recoveryKek, recoveryNonce, vaultId, recoveryWrapId, "recovery",
                )
            } finally {
                recoveryKek.fill(0)
            }

            val createdAt = java.time.Instant.now().toString()
            val q = ObscuraJson::quote
            val manifestJson = buildString {
                append("{\n")
                append("  \"format\": ${q(VaultManifest.FORMAT)},\n")
                append("  \"version\": $FORMAT_VERSION,\n")
                append("  \"vaultId\": ${q(vaultId)},\n")
                append("  \"createdAt\": ${q(createdAt)},\n")
                append("  \"content\": { \"chunkSize\": $chunkSize },\n")
                append("  \"keyWraps\": [\n")
                append("    {\n")
                append("      \"id\": ${q(passwordWrapId)},\n")
                append("      \"type\": \"password\",\n")
                append("      \"label\": \"Password\",\n")
                append("      \"kdf\": { \"alg\": \"argon2id\", \"m\": ${profile.memoryKiB}, ")
                append("\"t\": ${profile.iterations}, \"p\": ${profile.parallelism}, ")
                append("\"salt\": ${q(ObscuraCrypto.toB64u(passwordSalt))} },\n")
                append("      \"nonce\": ${q(ObscuraCrypto.toB64u(passwordNonce))},\n")
                append("      \"ciphertext\": ${q(ObscuraCrypto.toB64u(passwordCiphertext))},\n")
                append("      \"createdAt\": ${q(createdAt)}\n")
                append("    },\n")
                append("    {\n")
                append("      \"id\": ${q(recoveryWrapId)},\n")
                append("      \"type\": \"recovery\",\n")
                append("      \"label\": \"Recovery code\",\n")
                append("      \"kdf\": { \"alg\": \"hkdf-sha256\", ")
                append("\"salt\": ${q(ObscuraCrypto.toB64u(recoverySalt))} },\n")
                append("      \"nonce\": ${q(ObscuraCrypto.toB64u(recoveryNonce))},\n")
                append("      \"ciphertext\": ${q(ObscuraCrypto.toB64u(recoveryCiphertext))},\n")
                append("      \"createdAt\": ${q(createdAt)}\n")
                append("    }\n")
                append("  ]\n")
                append("}\n")
            }

            // Parsed back before writing. A manifest this side would not accept is one the web side
            // may not either, and a malformed manifest locks the user out of everything.
            val manifest = VaultManifest.parse(manifestJson)
            backend.put(VaultManifest.MANIFEST_PATH, manifestJson.toByteArray(StandardCharsets.UTF_8))

            val vault = ObscuraVault(manifest, masterKey, backend)
            vault.ensureDirectory(ROOT_DIR_ID)
            return CreateResult(vault, recoverySecret)
        }

        /** Read and validate the manifest without unlocking anything. */
        fun readManifest(backend: StorageBackend): VaultManifest =
            VaultManifest.parse(
                String(backend.get(VaultManifest.MANIFEST_PATH), StandardCharsets.UTF_8),
            )

        /**
         * Unlock with a password.
         *
         * Returns null on failure rather than distinguishing wrong-password from corrupt-wrap from
         * wrong-vault: an attacker probing a vault must learn only "it failed".
         */
        fun unlockWithPassword(backend: StorageBackend, password: String): ObscuraVault? =
            unlockWithPassword(backend, readManifest(backend), password)

        /**
         * Unlock with the 32-byte recovery secret — the bytes a recovery phrase or short code
         * decodes to.
         *
         * The secret is already uniform CSPRNG output, so the KEK comes from HKDF rather than
         * Argon2: there is nothing for a memory-hard KDF to defend when the input has 256 bits of
         * entropy, and making the recovery path slow would only punish the person using it.
         *
         * The caller owns [recoverySecret] and should zero it afterwards; this function does not,
         * because it does not know whether the caller still needs it.
         */
        fun unlockWithRecovery(
            backend: StorageBackend,
            manifest: VaultManifest,
            recoverySecret: ByteArray,
        ): ObscuraVault? {
            val wrap = manifest.wrapOfType("recovery") ?: return null
            val kek =
                ObscuraCrypto.deriveKekFromRecovery(
                    recoverySecret,
                    ObscuraCrypto.fromB64u(wrap.kdfSalt),
                )
            return try {
                val masterKey =
                    ObscuraCrypto.openMasterKey(
                        kek,
                        ObscuraCrypto.fromB64u(wrap.nonce),
                        ObscuraCrypto.fromB64u(wrap.ciphertext),
                        manifest.vaultId,
                        wrap.id,
                        wrap.type,
                    )
                ObscuraVault(manifest, masterKey, backend)
            } catch (_: Exception) {
                null
            } finally {
                kek.fill(0)
            }
        }

        /**
         * Unlock against an already-read manifest.
         *
         * Callers that had to read the manifest anyway — to tell "no vault here" apart from "wrong
         * password" — use this so unlocking costs one network round trip instead of two. On a phone
         * on mobile data that difference is visible.
         */
        fun unlockWithPassword(
            backend: StorageBackend,
            manifest: VaultManifest,
            password: String,
        ): ObscuraVault? {
            val wrap = manifest.wrapOfType("password") ?: return null
            val kek =
                ObscuraCrypto.deriveKekFromPassword(
                    password,
                    ObscuraCrypto.fromB64u(wrap.kdfSalt),
                    wrap.argonMemoryKiB,
                    wrap.argonIterations,
                    wrap.argonParallelism,
                )
            return try {
                val masterKey =
                    ObscuraCrypto.openMasterKey(
                        kek,
                        ObscuraCrypto.fromB64u(wrap.nonce),
                        ObscuraCrypto.fromB64u(wrap.ciphertext),
                        manifest.vaultId,
                        wrap.id,
                        wrap.type,
                    )
                ObscuraVault(manifest, masterKey, backend)
            } catch (_: Exception) {
                null
            } finally {
                kek.fill(0)
            }
        }

        /** Attach an already-unwrapped master key (biometric Keystore unlock, device handoff). */
        fun attach(
            manifest: VaultManifest,
            masterKey: ObscuraCrypto.MasterKey,
            backend: StorageBackend,
        ): ObscuraVault = ObscuraVault(manifest, masterKey, backend)
    }

    fun lock() = masterKey.destroy()

    // ── paths ───────────────────────────────────────────────────────────────────────────────────

    private fun splitPath(path: String): List<String> = path.split("/").filter { it.isNotEmpty() }

    private fun objectPath(dirId: String, storedName: String): String =
        "${ObscuraCrypto.directoryPath(masterKey.macKey, dirId)}/$storedName"

    /**
     * Directory marker.
     *
     * Backends are object stores with no real directories, so a marker keeps an empty directory
     * addressable and lets `list` tell "empty" apart from "absent". Named `.dir`, matching the
     * TypeScript side — and it is neither `.obs` nor `.obsd`, so `list` skips it.
     */
    private fun ensureDirectory(dirId: String) {
        val marker = "${ObscuraCrypto.directoryPath(masterKey.macKey, dirId)}/.dir"
        if (backend.stat(marker) == null) {
            backend.put(
                marker,
                ObscuraCrypto.encryptContent(masterKey.encKey, vaultId, dirId.toByteArray(StandardCharsets.UTF_8), chunkSize),
            )
        }
    }

    private fun resolveChildDirectory(parentDirId: String, name: String, create: Boolean): String? {
        val storedName = ObscuraCrypto.encryptName(masterKey, parentDirId, name, isDirectory = true)
        val path = objectPath(parentDirId, storedName)

        if (backend.stat(path) != null) {
            return String(
                ObscuraCrypto.decryptContent(masterKey.encKey, vaultId, backend.get(path)),
                StandardCharsets.UTF_8,
            )
        }
        if (!create) return null

        val childDirId = ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(16))
        backend.put(
            path,
            ObscuraCrypto.encryptContent(masterKey.encKey, vaultId, childDirId.toByteArray(StandardCharsets.UTF_8), chunkSize),
        )
        ensureDirectory(childDirId)
        return childDirId
    }

    private fun resolveParent(path: String, create: Boolean): Pair<String, String> {
        val segments = splitPath(path)
        require(segments.isNotEmpty()) { "path must not be empty" }
        var dirId = ROOT_DIR_ID
        for (segment in segments.dropLast(1)) {
            dirId = resolveChildDirectory(dirId, segment, create)
                ?: throw NotFoundException("no such directory: $segment")
        }
        return dirId to segments.last()
    }

    fun mkdirp(path: String): String {
        var dirId = ROOT_DIR_ID
        ensureDirectory(dirId)
        for (segment in splitPath(path)) {
            dirId = resolveChildDirectory(dirId, segment, create = true)!!
        }
        return dirId
    }

    // ── files ───────────────────────────────────────────────────────────────────────────────────

    fun writeFile(path: String, plaintext: ByteArray) {
        val (dirId, name) = resolveParent(path, create = true)
        val storedName = ObscuraCrypto.encryptName(masterKey, dirId, name)
        backend.put(
            objectPath(dirId, storedName),
            ObscuraCrypto.encryptContent(masterKey.encKey, vaultId, plaintext, chunkSize),
        )
    }

    fun readFile(path: String): ByteArray {
        val (dirId, name) = resolveParent(path, create = false)
        val storedName = ObscuraCrypto.encryptName(masterKey, dirId, name)
        return ObscuraCrypto.decryptContent(masterKey.encKey, vaultId, backend.get(objectPath(dirId, storedName)))
    }

    /**
     * Relocate a file within the vault — the counterpart of `Vault.moveFile` in crypto-core.
     *
     * Stored names are derived from the *parent directory id*, so a move is not a rename of one
     * object: it is a different name in a different place. The bytes are untouched, which is why
     * trashing a 4 GB video is cheap when the backend can move natively.
     */
    fun moveFile(from: String, to: String) {
        val (sourceDir, sourceName) = resolveParent(from, create = false)
        val source = objectPath(sourceDir, ObscuraCrypto.encryptName(masterKey, sourceDir, sourceName))

        val (targetDir, targetName) = resolveParent(to, create = true)
        val target = objectPath(targetDir, ObscuraCrypto.encryptName(masterKey, targetDir, targetName))

        if (source == target) return
        // StorageBackend.move defaults to copy-verify-delete; backends that can do it natively
        // (Drive, the filesystem) override it.
        backend.move(source, target)
    }

    fun deleteFile(path: String) {
        val (dirId, name) = resolveParent(path, create = false)
        backend.delete(objectPath(dirId, ObscuraCrypto.encryptName(masterKey, dirId, name)))
    }

    /**
     * Whether a file exists, without downloading it.
     *
     * False for a path whose parent directory is missing, rather than throwing: callers ask this to
     * decide whether to write, and "the folder isn't there yet" is not an error for them.
     */
    fun exists(path: String): Boolean =
        try {
            val (dirId, name) = resolveParent(path, create = false)
            backend.stat(objectPath(dirId, ObscuraCrypto.encryptName(masterKey, dirId, name))) != null
        } catch (_: NotFoundException) {
            false
        }

    /** Plaintext size without downloading the file — reads only the 92-byte header. */
    fun sizeOf(path: String): Long {
        val (dirId, name) = resolveParent(path, create = false)
        val storedName = ObscuraCrypto.encryptName(masterKey, dirId, name)
        val header = backend.get(objectPath(dirId, storedName), 0L..(ObscuraCrypto.HEADER_LEN - 1L))
        return ObscuraCrypto.parseHeader(masterKey.encKey, vaultId, header).plaintextSize
    }

    fun list(path: String = ""): List<Entry> {
        var dirId = ROOT_DIR_ID
        for (segment in splitPath(path)) {
            dirId = resolveChildDirectory(dirId, segment, create = false) ?: return emptyList()
        }

        val prefix = "${ObscuraCrypto.directoryPath(masterKey.macKey, dirId)}/"
        return backend.list(prefix)
            .mapNotNull { objectPath ->
                val storedName = objectPath.removePrefix(prefix)
                val isDirectory = storedName.endsWith(ObscuraCrypto.ENCRYPTED_DIR_SUFFIX)
                // `.dir` markers are neither `.obs` nor `.obsd` and must be skipped.
                if (!isDirectory && !storedName.endsWith(ObscuraCrypto.ENCRYPTED_NAME_SUFFIX)) {
                    return@mapNotNull null
                }
                Entry(ObscuraCrypto.decryptName(masterKey, dirId, storedName), storedName, isDirectory)
            }
            .sortedBy { it.name }
    }

    /**
     * Ciphertext byte range covering a plaintext range, plus how many bytes to discard from the
     * front of the decrypted result.
     *
     * This is what makes seeking work: to play from two minutes into a video, ask the backend for
     * exactly the covering bytes instead of downloading the file. Mirrors `contentRange` in
     * content.ts, including the inclusive end.
     */
    fun contentRange(
        plaintextStart: Long,
        plaintextLength: Long,
        header: ObscuraCrypto.ContentHeader,
    ): ContentRange {
        require(plaintextStart >= 0 && plaintextLength >= 0) { "negative range" }
        val chunkCount = ObscuraCrypto.chunkCountFor(header.plaintextSize, header.chunkSize)
        val clampedEnd = minOf(plaintextStart + plaintextLength, header.plaintextSize)
        val firstChunk = (plaintextStart / header.chunkSize).toInt()
        val lastChunk =
            minOf(
                chunkCount - 1,
                maxOf(firstChunk, Math.ceil(clampedEnd.toDouble() / header.chunkSize).toInt() - 1),
            )
        val perChunk = header.chunkSize.toLong() + ObscuraCrypto.GCM_TAG_LEN
        val start = ObscuraCrypto.HEADER_LEN + firstChunk * perChunk

        var end = start
        for (i in firstChunk..lastChunk) {
            val remaining = header.plaintextSize - i.toLong() * header.chunkSize
            end += minOf(header.chunkSize.toLong(), maxOf(0L, remaining)) + ObscuraCrypto.GCM_TAG_LEN
        }

        return ContentRange(
            start = start,
            end = end - 1, // inclusive, matching HTTP Range semantics
            firstChunk = firstChunk,
            lastChunk = lastChunk,
            skip = plaintextStart - firstChunk.toLong() * header.chunkSize,
        )
    }

    data class ContentRange(
        val start: Long,
        val end: Long,
        val firstChunk: Int,
        val lastChunk: Int,
        val skip: Long,
    )

    /** Reads the header of a stored file, for seeking and for showing sizes without downloading. */
    fun headerOf(path: String): ObscuraCrypto.ContentHeader {
        val (dirId, name) = resolveParent(path, create = false)
        val storedName = ObscuraCrypto.encryptName(masterKey, dirId, name)
        val header = backend.get(objectPath(dirId, storedName), 0L..(ObscuraCrypto.HEADER_LEN - 1L))
        return ObscuraCrypto.parseHeader(masterKey.encKey, vaultId, header)
    }

    /**
     * Decrypt a plaintext byte range, fetching only the ciphertext that covers it.
     *
     * The payoff for chunked encryption: this is what a Media3 `DataSource` calls to scrub through
     * an encrypted 4K video without pulling the whole file down first.
     */
    fun readRange(path: String, plaintextStart: Long, plaintextLength: Long): ByteArray {
        val (dirId, name) = resolveParent(path, create = false)
        val storedName = ObscuraCrypto.encryptName(masterKey, dirId, name)
        val stored = objectPath(dirId, storedName)

        val header = ObscuraCrypto.parseHeader(
            masterKey.encKey,
            vaultId,
            backend.get(stored, 0L..(ObscuraCrypto.HEADER_LEN - 1L)),
        )
        val range = contentRange(plaintextStart, plaintextLength, header)
        val ciphertext = backend.get(stored, range.start..range.end)

        val out = java.io.ByteArrayOutputStream()
        var offset = 0
        for (index in range.firstChunk..range.lastChunk) {
            val remaining = header.plaintextSize - index.toLong() * header.chunkSize
            val take = (minOf(header.chunkSize.toLong(), maxOf(0L, remaining)) + ObscuraCrypto.GCM_TAG_LEN).toInt()
            out.write(ObscuraCrypto.decryptChunk(header, index, ciphertext.copyOfRange(offset, offset + take)))
            offset += take
        }

        val decrypted = out.toByteArray()
        val from = range.skip.toInt().coerceAtMost(decrypted.size)
        val to = (from + plaintextLength).toInt().coerceAtMost(decrypted.size)
        return decrypted.copyOfRange(from, to)
    }
}
