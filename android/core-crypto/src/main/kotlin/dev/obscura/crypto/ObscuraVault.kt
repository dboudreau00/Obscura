package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.Closeable
import java.io.InputStream
import java.io.OutputStream
import java.nio.charset.StandardCharsets
import java.time.Instant
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.util.Locale

/** What a write does when the name is already used (spec section 7.4). */
enum class IfExists {
    /** Store nothing and say so. The default, because the file already there may be the only copy. */
    FAIL,

    /** Replace it. Only when the user chose to, or for the vault's own state files. */
    REPLACE,

    /** Keep both: the new one gets the next free name. */
    RENAME,
}

/** What a storage folder holds, found out without a password. */
enum class VaultState {
    /** No vault here. The only state in which one may be created. */
    NONE,
    READY,

    /** The manifest is there and unusable. A key backup can replace it. */
    DAMAGED,

    /** A newer Obscura made it. */
    NEWER,

    /** Encrypted files without the manifest that opens them. */
    MANIFEST_MISSING,
}

data class VaultStatus(val state: VaultState, val manifest: VaultManifest? = null, val problem: ObscuraException? = null)

/**
 * High-level vault operations — the Kotlin counterpart of `Vault` in packages/crypto-core.
 *
 * Everything below this is format detail; everything above it is UI. It lives in `:core-crypto`
 * rather than in `:app` for one reason: this is where the cross-platform bugs are. A path-resolution
 * or directory-marker mismatch between the two implementations does not fail loudly — it produces a
 * vault the phone writes and the browser cannot list, which is only discovered by a user who has
 * already trusted it with their photos. Keeping it here makes it testable on the JVM against the
 * same fixtures the TypeScript side produces.
 *
 * Safe to use from several threads, and on a phone it is: the backup worker writes while a screen lists. Names
 * are chosen and folders are made under a lock, or two writers settle on the same one and a file is lost.
 */
class ObscuraVault private constructor(
    manifest: VaultManifest,
    private val masterKey: ObscuraCrypto.MasterKey,
    val backend: StorageBackend,
) {
    /** The manifest as of the last read or change in this session. */
    @Volatile
    var manifest: VaultManifest = manifest
        private set

    val vaultId: String = manifest.vaultId
    val chunkSize: Int = manifest.chunkSize
    val isLocked: Boolean get() = masterKey.destroyed

    private val manifestGate = Any()
    private val folderGate = Any()
    private val claims = HashMap<String, Int>()

    /**
     * One entry of a folder. [size] is null when the stored object is too short or too long to be whole.
     * [modified] is in epoch milliseconds.
     */
    data class Entry(
        val name: String,
        val storedName: String,
        val isDirectory: Boolean,
        val size: Long? = null,
        val modified: Long? = null,
    )

    /**
     * A folder's entries, and the stored names of what is in it and cannot be read. Sync tools leave conflict
     * copies such as `name (1).obs`, which are not names this vault ever wrote.
     */
    data class Listing(val entries: List<Entry>, val unreadable: List<String>)

    /** A freshly created vault, plus the one-time recovery secret. */
    class CreateResult(val vault: ObscuraVault, val recoveryCode: ByteArray)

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

        /** Vault bookkeeping, not shown among the user's files. */
        const val INTERNAL_FOLDER = ".obscura"

        private val OBJECT_LOCATION = Regex("^d/[A-Z2-7]{2}/[A-Z2-7]{30}/")

        private val ISO: DateTimeFormatter =
            DateTimeFormatter.ofPattern("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.ROOT).withZone(ZoneOffset.UTC)

        /** Milliseconds and plain digits, whatever the phone's language and however exact its clock. */
        internal fun timestamp(at: Instant = Instant.now()): String = ISO.format(at)

        /**
         * Create a vault and leave it unlocked.
         *
         * Refuses where a manifest exists, and where encrypted files lie without one. The manifest holds the
         * only wrapped copies of the key, so replacing it destroys the vault that was there.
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
            val occupied = "There is already a vault here. Unlock it, or choose another folder."
            if (backend.stat(VaultManifest.MANIFEST_PATH) != null) throw VaultExistsException(occupied)
            if (holdsObjects(backend)) throw ManifestMissingException()

            val vaultId = "vlt_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}"
            val masterKey = ObscuraCrypto.MasterKey.generate()
            val recoverySecret = ObscuraCrypto.randomBytes(32)

            // Parsed back before writing. A manifest this side would not accept is one the web side
            // may not either, and a malformed manifest locks the user out of everything.
            val manifest = VaultManifest.parse(
                ObscuraJson.write(
                    mapOf(
                        "format" to VaultManifest.FORMAT,
                        "version" to VaultManifest.FORMAT_VERSION,
                        "vaultId" to vaultId,
                        "createdAt" to timestamp(),
                        "content" to mapOf("chunkSize" to chunkSize),
                        "keyWraps" to listOf(
                            passwordWrap(masterKey, vaultId, "Password", password, profile),
                            recoveryWrap(masterKey, vaultId, recoverySecret),
                        ),
                    ),
                ),
            )
            val bytes = manifest.rawJson.toByteArray(StandardCharsets.UTF_8)
            try {
                backend.put(VaultManifest.MANIFEST_PATH, ByteArrayInputStream(bytes), bytes.size.toLong(), replace = false)
            } catch (_: AlreadyExistsException) {
                throw VaultExistsException(occupied)
            }

            val vault = ObscuraVault(manifest, masterKey, backend)
            try {
                vault.ensureDirectory(ROOT_DIR_ID)
            } catch (error: Exception) {
                // A full disk, say. Left behind, this manifest would be a vault whose recovery phrase nobody ever
                // saw, and it holds nothing yet.
                backend.delete(VaultManifest.MANIFEST_PATH)
                throw error
            }
            return CreateResult(vault, recoverySecret)
        }

        /** Read and validate the manifest without unlocking anything. */
        fun readManifest(backend: StorageBackend): VaultManifest =
            VaultManifest.parse(String(backend.get(VaultManifest.MANIFEST_PATH), StandardCharsets.UTF_8))

        /**
         * Look at a storage folder and say what is in it.
         *
         * Only [VaultState.NONE] may lead to "create a vault". A manifest that is damaged, newer or missing from
         * between its own files each needs something else, and all four used to look the same.
         */
        fun inspect(backend: StorageBackend): VaultStatus = try {
            VaultStatus(VaultState.READY, readManifest(backend))
        } catch (_: NotFoundException) {
            if (holdsObjects(backend)) VaultStatus(VaultState.MANIFEST_MISSING, problem = ManifestMissingException())
            else VaultStatus(VaultState.NONE)
        } catch (error: NewerVersionException) {
            VaultStatus(VaultState.NEWER, problem = error)
        } catch (error: DamagedManifestException) {
            VaultStatus(VaultState.DAMAGED, problem = error)
        }

        private fun holdsObjects(backend: StorageBackend): Boolean =
            backend.list("d/").any { OBJECT_LOCATION.containsMatchIn(it) }

        /**
         * Unlock with a password.
         *
         * Returns null when it does not open the vault, without saying whether the password or the wrap was at
         * fault: an attacker probing a vault must learn only "it failed". A wrap that is visibly damaged is an
         * error of its own, because sending someone off to remember a password that was right helps nobody.
         */
        fun unlockWithPassword(backend: StorageBackend, password: String): ObscuraVault? =
            unlockWithPassword(backend, readManifest(backend), password)

        /**
         * Unlock against an already-read manifest.
         *
         * Callers that had to read the manifest anyway — to tell "no vault here" apart from "wrong
         * password" — use this so unlocking costs one network round trip instead of two. On a phone
         * on mobile data that difference is visible.
         */
        fun unlockWithPassword(backend: StorageBackend, manifest: VaultManifest, password: String): ObscuraVault? =
            openWithPassword(manifest, password)?.let { (key, _) -> ObscuraVault(manifest, key, backend) }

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
        fun unlockWithRecovery(backend: StorageBackend, manifest: VaultManifest, recoverySecret: ByteArray): ObscuraVault? =
            openWithRecovery(manifest, recoverySecret)?.let { ObscuraVault(manifest, it, backend) }

        /**
         * Put the manifest from a key backup back, and open the vault with it. Null when the password is wrong,
         * and then nothing was written.
         *
         * The vault is opened in memory first, and has to fit the encrypted files that are here. So a restore
         * never leaves behind a manifest that its owner cannot open, or one that belongs to other files.
         */
        fun restoreWithPassword(backend: StorageBackend, manifestJson: String, password: String): ObscuraVault? {
            val manifest = checkRestorable(backend, manifestJson)
            return openWithPassword(manifest, password)?.let { (key, _) -> restore(backend, manifest, key) }
        }

        /** The same with the recovery secret. The caller owns it and should zero it afterwards. */
        fun restoreWithRecovery(backend: StorageBackend, manifestJson: String, recoverySecret: ByteArray): ObscuraVault? {
            val manifest = checkRestorable(backend, manifestJson)
            return openWithRecovery(manifest, recoverySecret)?.let { restore(backend, manifest, it) }
        }

        private fun checkRestorable(backend: StorageBackend, manifestJson: String): VaultManifest {
            val manifest = VaultManifest.parse(manifestJson)
            val status = inspect(backend)
            if (status.state == VaultState.NEWER) throw status.problem!!
            if (status.manifest != null && status.manifest.vaultId != manifest.vaultId) {
                throw ObscuraException("This key backup belongs to a different vault than the one in this folder. Nothing was changed.")
            }
            return manifest
        }

        private fun restore(backend: StorageBackend, manifest: VaultManifest, key: ObscuraCrypto.MasterKey): ObscuraVault {
            val vault = ObscuraVault(manifest, key, backend)
            if (backend.list(vault.folderPrefix(ROOT_DIR_ID)).isEmpty()) {
                val found = holdsObjects(backend)
                key.destroy()
                throw ObscuraException(
                    if (found) "This key backup belongs to a different vault than the files in this folder. Nothing was changed."
                    else "There are no encrypted files in this folder. Choose the folder that holds them. Nothing was changed.",
                )
            }
            backend.put(VaultManifest.MANIFEST_PATH, manifest.rawJson.toByteArray(StandardCharsets.UTF_8))
            return vault
        }

        /** A vault around a master key that was opened in some other way. */
        fun attach(
            manifest: VaultManifest,
            masterKey: ObscuraCrypto.MasterKey,
            backend: StorageBackend,
        ): ObscuraVault = ObscuraVault(manifest, masterKey, backend)

        private fun openWithPassword(manifest: VaultManifest, password: String): Pair<ObscuraCrypto.MasterKey, String>? {
            val wrap = manifest.wrapOfType("password")
                ?: throw ObscuraException("This vault has no password. Use your recovery phrase.")
            assertKnownMethod(wrap, "argon2id")
            val kek = ObscuraCrypto.deriveKekFromPassword(
                password, wrap.decode().salt, wrap.argonMemoryKiB, wrap.argonIterations, wrap.argonParallelism,
            )
            return openWrap(wrap, manifest.vaultId, kek)?.let { it to wrap.id }
        }

        private fun openWithRecovery(manifest: VaultManifest, recoverySecret: ByteArray): ObscuraCrypto.MasterKey? {
            val wrap = manifest.wrapOfType("recovery")
                ?: throw ObscuraException("This vault has no recovery phrase. Use your password.")
            assertKnownMethod(wrap, "hkdf-sha256")
            return openWrap(wrap, manifest.vaultId, ObscuraCrypto.deriveKekFromRecovery(recoverySecret, wrap.decode().salt))
        }

        /** A key derived in a way this build does not know would only ever look like a wrong password. */
        private fun assertKnownMethod(wrap: VaultManifest.KeyWrap, method: String) {
            if (wrap.kdfAlg != method) throw NewerVersionException()
        }

        /** Open one wrap and zero the key it was opened with. Null when that key does not fit. */
        private fun openWrap(wrap: VaultManifest.KeyWrap, vaultId: String, kek: ByteArray): ObscuraCrypto.MasterKey? {
            val bytes = wrap.decode()
            return try {
                ObscuraCrypto.openMasterKey(kek, bytes.nonce, bytes.ciphertext, vaultId, wrap.id, wrap.type)
            } catch (_: IntegrityException) {
                null
            } finally {
                kek.fill(0)
            }
        }

        private fun passwordWrap(
            masterKey: ObscuraCrypto.MasterKey, vaultId: String, label: String, password: String, profile: Argon2Profile,
        ): Map<String, Any?> {
            val salt = ObscuraCrypto.randomBytes(32)
            val kek = ObscuraCrypto.deriveKekFromPassword(
                password, salt, profile.memoryKiB, profile.iterations, profile.parallelism,
            )
            return sealWrap(
                masterKey, vaultId, "password", label, kek,
                mapOf(
                    "alg" to "argon2id",
                    "m" to profile.memoryKiB,
                    "t" to profile.iterations,
                    "p" to profile.parallelism,
                    "salt" to ObscuraCrypto.toB64u(salt),
                ),
            )
        }

        private fun recoveryWrap(masterKey: ObscuraCrypto.MasterKey, vaultId: String, secret: ByteArray): Map<String, Any?> {
            val salt = ObscuraCrypto.randomBytes(32)
            return sealWrap(
                masterKey, vaultId, "recovery", "Recovery code", ObscuraCrypto.deriveKekFromRecovery(secret, salt),
                mapOf("alg" to "hkdf-sha256", "salt" to ObscuraCrypto.toB64u(salt)),
            )
        }

        private fun sealWrap(
            masterKey: ObscuraCrypto.MasterKey, vaultId: String, type: String, label: String, kek: ByteArray, kdf: Map<String, Any?>,
        ): Map<String, Any?> {
            val wrapId = "wrp_${ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(12))}"
            val nonce = ObscuraCrypto.randomBytes(ObscuraCrypto.GCM_NONCE_LEN)
            val ciphertext = try {
                ObscuraCrypto.sealMasterKey(masterKey, kek, nonce, vaultId, wrapId, type)
            } finally {
                kek.fill(0)
            }
            return mapOf(
                "id" to wrapId,
                "type" to type,
                "label" to label,
                "kdf" to kdf,
                "nonce" to ObscuraCrypto.toB64u(nonce),
                "ciphertext" to ObscuraCrypto.toB64u(ciphertext),
                "createdAt" to timestamp(),
            )
        }

        internal fun splitPath(path: String): List<String> = path.split("/").filter { it.isNotEmpty() }
    }

    fun lock() = masterKey.destroy()

    /**
     * The same vault at another place, opened with the key this one has. Fails when that is not a copy of this vault, or
     * cannot be read. It is locked on its own.
     */
    fun at(place: StorageBackend): ObscuraVault {
        val there = readManifest(place)
        if (there.vaultId != vaultId) throw VaultExistsException("That folder holds another vault.")
        return ObscuraVault(there, ObscuraCrypto.MasterKey.take(masterKey.raw), place).also { copy ->
            val here = listDetailed().entries.map { it.name to it.size }
            if (copy.listDetailed().entries.map { it.name to it.size } != here) throw IntegrityException("The copy does not hold the same files.")
        }
    }

    // ── key wraps ───────────────────────────────────────────────────────────────────────────────

    /**
     * Change the manifest: read it as stored now, apply [change], write it, and use the result for the rest of the
     * session (spec section 4.1).
     *
     * Never from a copy read at unlock. A second change in one session would undo the first that way, so that the
     * old password works again and the phrase just written down does not. Fields this build does not know are
     * kept, because the change works on the stored JSON and not on the parsed object.
     */
    fun updateManifest(change: (MutableMap<String, Any?>) -> Unit) = synchronized(manifestGate) {
        masterKey.assertLive()
        @Suppress("UNCHECKED_CAST")
        val json = ObscuraJson.parseObject(storedManifest().rawJson.trimStart('\uFEFF')) as MutableMap<String, Any?>
        change(json)
        val next = VaultManifest.parse(ObscuraJson.write(json))
        if (next.vaultId != vaultId) throw ObscuraException("refusing to change the vault id")

        masterKey.assertLive()
        backend.put(VaultManifest.MANIFEST_PATH, next.rawJson.toByteArray(StandardCharsets.UTF_8))
        manifest = next
    }

    /** The manifest as stored now, which another device may have changed since the unlock. */
    internal fun storedManifest(): VaultManifest {
        val stored = try {
            readManifest(backend)
        } catch (_: NotFoundException) {
            throw ManifestMissingException()
        }
        if (stored.vaultId != vaultId) throw anotherVault()
        return stored
    }

    private fun anotherVault() = ObscuraException(
        "The folder now holds a different vault. Lock this one and open it again. Nothing was changed.",
    )

    /** Prove a password against the manifest as stored now, and that it opens this very vault. Returns the wrap's id. */
    internal fun verifyPassword(password: String): String {
        val (key, wrapId) = openWithPassword(storedManifest(), password) ?: throw WrongPasswordException()
        assertOurs(key)
        return wrapId
    }

    /** The same for the recovery phrase. */
    internal fun verifyRecovery(recoverySecret: ByteArray) =
        assertOurs(openWithRecovery(storedManifest(), recoverySecret) ?: throw WrongPhraseException())

    /** Check that a key from the stored manifest is the one this vault was opened with, and zero it. */
    private fun assertOurs(key: ObscuraCrypto.MasterKey) {
        val theirs = key.raw
        val ours = masterKey.raw
        key.destroy()
        try {
            if (!java.security.MessageDigest.isEqual(theirs, ours)) throw anotherVault()
        } finally {
            theirs.fill(0)
            ours.fill(0)
        }
    }

    internal fun newPasswordWrap(password: String, profile: Argon2Profile) =
        passwordWrap(masterKey, vaultId, "Password", password, profile)

    internal fun newRecoveryWrap(secret: ByteArray) = recoveryWrap(masterKey, vaultId, secret)

    // ── paths ───────────────────────────────────────────────────────────────────────────────────

    internal fun folderPrefix(dirId: String): String = "${ObscuraCrypto.directoryPath(masterKey.macKey, dirId)}/"

    /** Everything that lies in a folder as storage sees it, whether it can be read or not. */
    internal fun objectsIn(folder: String): List<String> = backend.list(folderPrefix(resolveDirectory(splitPath(folder), create = false)))

    private fun objectPath(dirId: String, name: String, isDirectory: Boolean = false): String =
        folderPrefix(dirId) + ObscuraCrypto.encryptName(masterKey, dirId, name, isDirectory)

    /**
     * Encrypt a stream into an object. Everything the vault stores under its key goes through here, so the check
     * that the key is still live after the last encryption is made in one place, at the end of
     * [EncryptingInputStream].
     */
    private fun store(objectPath: String, source: InputStream, length: Long, replace: Boolean) =
        EncryptingInputStream(source, length, masterKey, vaultId, chunkSize).use {
            backend.put(objectPath, it, ObscuraCrypto.ciphertextSizeOf(length, chunkSize), replace)
        }

    /** Store a directory id, the content of pointers and markers. False when the object already exists. */
    private fun putDirectoryId(objectPath: String, dirId: String): Boolean = try {
        val bytes = dirId.toByteArray(StandardCharsets.UTF_8)
        store(objectPath, ByteArrayInputStream(bytes), bytes.size.toLong(), replace = false)
        true
    } catch (_: AlreadyExistsException) {
        false
    }

    /**
     * Parse a header. A key that was zeroed halfway makes it fail to verify, and "damaged" is the wrong thing to
     * say about a file that only met a lock.
     */
    private fun openHeader(bytes: ByteArray): ObscuraCrypto.ContentHeader = try {
        ObscuraCrypto.parseHeader(masterKey.encKey, vaultId, bytes)
    } catch (error: IntegrityException) {
        masterKey.assertLive()
        throw error
    }

    /**
     * Directory marker.
     *
     * Backends are object stores with no real directories, so a marker keeps an empty directory
     * addressable and lets `list` tell "empty" apart from "absent". Named `.dir`, matching the
     * TypeScript side — and it is neither `.obs` nor `.obsd`, so `list` skips it.
     */
    private fun ensureDirectory(dirId: String) {
        val marker = "${folderPrefix(dirId)}.dir"
        if (backend.stat(marker) == null) putDirectoryId(marker, dirId)
    }

    /**
     * The id a pointer holds, or null when there is no such folder.
     *
     * Asks for the object itself and not first whether it exists. Every level of every path comes through here,
     * and over a network each question is a round trip.
     */
    private fun readPointer(pointer: String, name: String): String? = try {
        val raw = backend.get(pointer)
        String(ObscuraCrypto.decryptContent(openHeader(raw), raw), StandardCharsets.UTF_8)
    } catch (_: NotFoundException) {
        null
    } catch (error: ObscuraException) {
        if (error !is IntegrityException && error !is FormatException) throw error
        throw IntegrityException("The folder $name cannot be opened, because the entry that points to it is damaged.")
    }

    private fun noFolder(name: String) = NotFoundException("There is no folder called $name.")

    /**
     * Find a folder, or with [create] make it. Whoever creates holds the folder lock: two threads that both find
     * it missing would each invent an id for it, and everything written under the id that loses is out of reach.
     */
    private fun resolveChildDirectory(parentDirId: String, name: String, create: Boolean): String {
        val pointer = objectPath(parentDirId, name, isDirectory = true)
        readPointer(pointer, name)?.let { return it }
        if (!create) throw noFolder(name)

        check(Thread.holdsLock(folderGate)) { "folders are made under the folder lock" }
        putDirectoryId(pointer, ObscuraCrypto.toB64u(ObscuraCrypto.randomBytes(16)))
        // Another device may have made the same folder in the same moment. What is stored decides.
        val dirId = readPointer(pointer, name) ?: throw noFolder(name)
        ensureDirectory(dirId)
        return dirId
    }

    private fun resolveDirectory(segments: List<String>, create: Boolean): String =
        segments.fold(ROOT_DIR_ID) { dirId, segment -> resolveChildDirectory(dirId, segment, create) }

    private fun resolveParent(path: String, create: Boolean): Pair<String, String> {
        val segments = splitPath(path)
        if (segments.isEmpty()) throw ObscuraException("path must not be empty")
        // The last name is checked before any folder is made for it. Refusing it afterwards left empty folders.
        ObscuraCrypto.encryptName(masterKey, ROOT_DIR_ID, segments.last())
        return resolveDirectory(segments.dropLast(1), create) to segments.last()
    }

    private fun locate(path: String): String = resolveParent(path, create = false).let { (dirId, name) -> objectPath(dirId, name) }

    private fun inFolderOf(path: String, name: String): String = (splitPath(path).dropLast(1) + name).joinToString("/")

    /**
     * Nothing may be written where nothing can open it.
     *
     * The folder can be emptied, or swapped for another one, while the vault is open: a card that was changed, a
     * sync tool that cleaned up. Files written there would be stored, reported as stored, and belong to no manifest.
     */
    private fun assertManifestPresent() {
        if (backend.stat(VaultManifest.MANIFEST_PATH) == null) throw ManifestMissingException()
    }

    /**
     * A name chosen for a file that is being written.
     *
     * The object is not in storage until the write ends, so a second writer cannot see it there. Held here until
     * then, or two photos called IMG_0001.jpg both settle on the first free name.
     */
    private inner class Claim(val name: String, val objectPath: String) : Closeable {
        override fun close(): Unit = synchronized(claims) {
            val holders = claims.getValue(objectPath) - 1
            claims[objectPath] = holders
            if (holders == 0) claims.remove(objectPath)
        }
    }

    /**
     * Find or make the folder of [path] and settle on a name in it.
     *
     * Both under the folder lock. Otherwise the folder could be deleted in between, and the file would land in a
     * place that nothing points to.
     */
    private fun claim(path: String, ifExists: IfExists): Claim = synchronized(folderGate) {
        val (dirId, wanted) = resolveParent(path, create = true)
        synchronized(claims) {
            val taken = { name: String -> objectPath(dirId, name).let { it in claims || backend.stat(it) != null } }
            val name = when (ifExists) {
                IfExists.RENAME -> ObscuraCrypto.freeName(wanted, taken)
                IfExists.FAIL -> if (taken(wanted)) throw nameTaken(wanted) else wanted
                IfExists.REPLACE -> wanted
            }
            val target = objectPath(dirId, name)
            claims[target] = (claims[target] ?: 0) + 1
            Claim(name, target)
        }
    }

    private fun nameTaken(name: String) = AlreadyExistsException("There is already a file called $name.")

    private fun noFile(path: String) = NotFoundException("There is no file called ${splitPath(path).last()}.")

    // ── files ───────────────────────────────────────────────────────────────────────────────────

    fun mkdirp(path: String): String {
        assertManifestPresent()
        return synchronized(folderGate) {
            ensureDirectory(ROOT_DIR_ID)
            resolveDirectory(splitPath(path), create = true)
        }
    }

    /** Store a file. Returns the path it was stored under, which differs only with [IfExists.RENAME]. */
    fun writeFile(path: String, plaintext: ByteArray, ifExists: IfExists = IfExists.FAIL): String =
        writeFile(path, plaintext.size.toLong(), ByteArrayInputStream(plaintext), ifExists)

    /**
     * Store a file of a known [size] from a stream, chunk by chunk.
     *
     * A source that ends early or runs long stores nothing, and neither does a vault that is locked before the last
     * byte is encrypted. Does not close [source].
     */
    fun writeFile(path: String, size: Long, source: InputStream, ifExists: IfExists = IfExists.FAIL): String {
        require(size >= 0) { "negative size" }
        assertManifestPresent()
        return claim(path, ifExists).use { claim ->
            try {
                store(claim.objectPath, source, size, replace = ifExists == IfExists.REPLACE)
            } catch (_: AlreadyExistsException) {
                // Another program took the name while this one was encrypting.
                throw nameTaken(claim.name)
            }
            inFolderOf(path, claim.name)
        }
    }

    /** Read an object, and when it is not there name the file rather than its place in storage. */
    private fun fetch(path: String, objectPath: String, range: LongRange? = null): ByteArray = try {
        backend.get(objectPath, range)
    } catch (_: NotFoundException) {
        throw noFile(path)
    }

    fun readFile(path: String): ByteArray {
        val raw = fetch(path, locate(path))
        return ObscuraCrypto.decryptContent(openHeader(raw), raw)
    }

    /**
     * Decrypt a file into [destination], chunk by chunk. Returns its size.
     *
     * Each chunk is verified before it is written, but a file damaged near its end fails after the chunks before it
     * have gone out. Whoever owns the destination has to discard it then. Does not close it.
     */
    fun readTo(path: String, destination: OutputStream): Long {
        val objectPath = locate(path)
        val stored = backend.stat(objectPath) ?: throw noFile(path)
        return backend.open(objectPath).use { source ->
            fun fill(into: ByteArray, length: Int) {
                if (source.readFully(into, length) < length) throw IntegrityException("This file is incomplete or damaged.")
            }

            val head = ByteArray(ObscuraCrypto.HEADER_LEN)
            fill(head, head.size)
            val header = openHeader(head)
            ObscuraCrypto.assertStoredSize(header, stored)

            val plain = ByteArray(minOf(header.chunkSize.toLong(), header.plaintextSize).toInt())
            val sealed = ByteArray(plain.size + ObscuraCrypto.GCM_TAG_LEN)
            val cipher = ObscuraCrypto.ChunkCipher(header)
            try {
                for (index in 0 until header.chunkCount) {
                    val length = header.chunkLength(index)
                    fill(sealed, length + ObscuraCrypto.GCM_TAG_LEN)
                    cipher.open(index, sealed, 0, length + ObscuraCrypto.GCM_TAG_LEN, plain, 0)
                    destination.write(plain, 0, length)
                }
            } finally {
                plain.fill(0)
            }
            header.plaintextSize
        }
    }

    /**
     * Relocate a file within the vault — the counterpart of `Vault.moveFile` in crypto-core.
     *
     * Stored names are derived from the *parent directory id*, so a move is not a rename of one
     * object: it is a different name in a different place. The bytes are untouched, which is why
     * trashing a 4 GB video is cheap when the backend can move natively.
     *
     * Never replaces a file: an occupied target is refused, or stepped around with [IfExists.RENAME]. Returns the
     * path used.
     */
    fun moveFile(from: String, to: String, ifExists: IfExists = IfExists.FAIL): String {
        require(ifExists != IfExists.REPLACE) { "a move never replaces a file" }
        val source = locate(from)
        if (backend.stat(source) == null) throw noFile(from)

        assertManifestPresent()
        if (splitPath(from) == splitPath(to)) return splitPath(to).joinToString("/")
        return claim(to, ifExists).use { claim ->
            masterKey.assertLive()
            try {
                backend.move(source, claim.objectPath)
            } catch (_: AlreadyExistsException) {
                throw nameTaken(claim.name)
            }
            inFolderOf(to, claim.name)
        }
    }

    /**
     * Destroy a file. There is no way back: application code should almost always call [Trash.move] instead,
     * because no support ticket undoes this in a vault nobody else can read.
     */
    fun deletePermanently(path: String) = backend.delete(locate(path))

    /**
     * Whether a file exists, without downloading it.
     *
     * False for a path whose parent directory is missing, rather than throwing: callers ask this to
     * decide whether to write, and "the folder isn't there yet" is not an error for them.
     */
    fun exists(path: String): Boolean =
        try {
            backend.stat(locate(path)) != null
        } catch (_: NotFoundException) {
            false
        }

    /** Plaintext size without downloading the file — reads only the 92-byte header. */
    fun sizeOf(path: String): Long = headerOf(path).plaintextSize

    /**
     * The size to show for a file, from the length of its object. Unlike [sizeOf] this never opens the file, so it
     * also has an answer for one that is damaged.
     */
    internal fun apparentSizeOf(path: String): Long {
        val stored = backend.stat(locate(path)) ?: throw noFile(path)
        return ObscuraCrypto.plaintextSizeOf(stored, chunkSize)
            ?: maxOf(0L, stored - ObscuraCrypto.ciphertextSizeOf(0, chunkSize))
    }

    /** Reads the header of a stored file, for seeking and for showing sizes without downloading. */
    fun headerOf(path: String): ObscuraCrypto.ContentHeader =
        openHeader(fetch(path, locate(path), 0L..(ObscuraCrypto.HEADER_LEN - 1L)))

    // ── folders ─────────────────────────────────────────────────────────────────────────────────

    fun list(path: String = ""): List<Entry> = listDetailed(path).entries

    fun listDetailed(path: String = ""): Listing {
        val dirId = resolveDirectory(splitPath(path), create = false)
        val prefix = folderPrefix(dirId)
        val objects = backend.listObjects(prefix)
        // Not even the marker: the folder is absent rather than empty, and so may the whole vault be.
        if (objects.isEmpty()) assertManifestPresent()

        val entries = ArrayList<Entry>(objects.size)
        val unreadable = ArrayList<String>()
        for (stored in objects) {
            val storedName = stored.path.removePrefix(prefix)
            val isDirectory = storedName.endsWith(ObscuraCrypto.ENCRYPTED_DIR_SUFFIX)
            // `.dir` markers are neither `.obs` nor `.obsd` and must be skipped.
            if (!isDirectory && !storedName.endsWith(ObscuraCrypto.ENCRYPTED_NAME_SUFFIX)) continue
            try {
                val name = ObscuraCrypto.decryptName(masterKey, dirId, storedName)
                val size = if (isDirectory) null else ObscuraCrypto.plaintextSizeOf(stored.size, chunkSize)
                entries += Entry(name, storedName, isDirectory, size, stored.modified)
            } catch (error: ObscuraException) {
                if (error is VaultLockedException) throw error
                // One stray file must not close the folder it sits in (spec section 7.5).
                unreadable += storedName
            }
        }
        // A key zeroed in the middle makes good names unreadable. That is a lock, not damage.
        masterKey.assertLive()
        return Listing(entries.sortedBy { it.name }, unreadable)
    }

    private fun userFolder(path: String): List<String> {
        val segments = splitPath(path)
        if (segments.isEmpty()) throw ObscuraException("The top folder cannot be renamed or deleted.")
        if (segments[0] == INTERNAL_FOLDER) {
            throw ObscuraException("$INTERNAL_FOLDER is used by Obscura itself and stays where it is.")
        }
        return segments
    }

    /**
     * Rename or move a folder. Everything inside follows, because a folder's contents hang from its id and only the
     * pointer that names it changes.
     *
     * The new pointer is written before the old one goes. Interrupted in between, the folder has two names; in the
     * other order it would have none.
     */
    fun renameFolder(from: String, to: String) {
        val source = userFolder(from)
        val target = userFolder(to)
        if (source == target) return
        if (target.size > source.size && target.subList(0, source.size) == source) {
            throw ObscuraException("A folder cannot be moved into itself.")
        }

        synchronized(folderGate) {
            val oldPointer = objectPath(resolveDirectory(source.dropLast(1), create = false), source.last(), isDirectory = true)
            val dirId = readPointer(oldPointer, source.last()) ?: throw noFolder(source.last())

            val newPointer = objectPath(resolveDirectory(target.dropLast(1), create = false), target.last(), isDirectory = true)
            if (!putDirectoryId(newPointer, dirId)) {
                throw AlreadyExistsException("There is already a folder called ${target.last()}.")
            }
            try {
                backend.delete(oldPointer)
            } catch (error: Exception) {
                // Back to one name. The old pointer is untouched, so this loses nothing.
                backend.delete(newPointer)
                throw error
            }
        }
    }

    /**
     * Remove a folder that has nothing left in it. False, and nothing removed, when it does.
     *
     * Checked again after the pointer is gone: a file another device adds in that moment would be out of reach, so
     * the pointer goes back.
     */
    internal fun removeEmptyFolder(path: String): Boolean {
        val segments = userFolder(path)
        return synchronized(folderGate) {
            val pointer = objectPath(resolveDirectory(segments.dropLast(1), create = false), segments.last(), isDirectory = true)
            val dirId = readPointer(pointer, segments.last()) ?: throw noFolder(segments.last())
            val prefix = folderPrefix(dirId)
            val marker = "$prefix.dir"

            // A file on its way into this folder is not in storage yet. Its claim says so.
            fun empty() = synchronized(claims) { claims.keys.none { it.startsWith(prefix) } } &&
                backend.list(prefix).all { it == marker }

            if (!empty()) return@synchronized false
            backend.delete(pointer)
            if (!empty()) {
                putDirectoryId(pointer, dirId)
                return@synchronized false
            }
            backend.delete(marker)
            true
        }
    }

    // ── ranges ──────────────────────────────────────────────────────────────────────────────────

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
        val clampedEnd = minOf(plaintextStart + plaintextLength, header.plaintextSize)
        val firstChunk = minOf(header.chunkCount - 1L, plaintextStart / header.chunkSize).toInt()
        val lastChunk = maxOf(firstChunk.toLong(), (clampedEnd - 1) / header.chunkSize).toInt()
        val perChunk = header.chunkSize.toLong() + ObscuraCrypto.GCM_TAG_LEN
        val start = ObscuraCrypto.HEADER_LEN + firstChunk * perChunk
        val end = ObscuraCrypto.HEADER_LEN + lastChunk * perChunk + header.chunkLength(lastChunk) + ObscuraCrypto.GCM_TAG_LEN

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

    /**
     * Decrypt a plaintext byte range, fetching only the ciphertext that covers it. Past the end there is nothing.
     *
     * The payoff for chunked encryption: this is what a Media3 `DataSource` calls to scrub through
     * an encrypted 4K video without pulling the whole file down first.
     */
    fun readRange(path: String, plaintextStart: Long, plaintextLength: Long): ByteArray {
        val stored = locate(path)
        return readRange(path, stored, openHeader(fetch(path, stored, 0L..(ObscuraCrypto.HEADER_LEN - 1L))), plaintextStart, plaintextLength)
    }

    private fun readRange(
        path: String, stored: String, header: ObscuraCrypto.ContentHeader, plaintextStart: Long, plaintextLength: Long,
    ): ByteArray {
        if (plaintextLength == 0L || plaintextStart >= header.plaintextSize) return ByteArray(0)
        val range = contentRange(plaintextStart, plaintextLength, header)
        val ciphertext = fetch(path, stored, range.start..range.end)
        if (ciphertext.size.toLong() != range.end - range.start + 1) {
            throw IntegrityException("This file is incomplete or damaged.")
        }

        val chunks = range.lastChunk - range.firstChunk + 1
        val decrypted = ByteArray(ciphertext.size - chunks * ObscuraCrypto.GCM_TAG_LEN)
        val cipher = ObscuraCrypto.ChunkCipher(header)
        var from = 0
        var to = 0
        for (index in range.firstChunk..range.lastChunk) {
            val take = header.chunkLength(index) + ObscuraCrypto.GCM_TAG_LEN
            to += cipher.open(index, ciphertext, from, take, decrypted, to)
            from += take
        }
        val skip = range.skip.toInt()
        return decrypted.copyOfRange(skip, minOf(skip + plaintextLength, decrypted.size.toLong()).toInt())
    }

    /**
     * One file, open for reading in pieces.
     *
     * Its place in storage and its header are looked up once. Playing a video asks for hundreds of pieces, and
     * finding the file again for each of them was most of the work.
     */
    inner class OpenFile internal constructor(private val path: String) {
        private val stored = locate(path)
        private val header = openHeader(fetch(path, stored, 0L..(ObscuraCrypto.HEADER_LEN - 1L)))
        val size: Long get() = header.plaintextSize

        fun read(start: Long, length: Long): ByteArray {
            // The chunks hang from the file's own key, so nothing else would stop a player that outlives the lock.
            masterKey.assertLive()
            return readRange(path, stored, header, start, length)
        }

        /** The content from its start, for code that pulls it instead of having it pushed by [readTo]. */
        fun stream(): InputStream = object : InputStream() {
            private var piece = ByteArray(0)
            private var next = 0
            private var position = 0L

            override fun read(into: ByteArray, off: Int, len: Int): Int {
                if (len == 0) return 0
                if (next == piece.size) {
                    piece = read(position, chunkSize.toLong())
                    next = 0
                    position += piece.size
                    if (piece.isEmpty()) return -1
                }
                val take = minOf(len, piece.size - next)
                piece.copyInto(into, off, next, next + take)
                next += take
                return take
            }

            override fun read(): Int {
                val one = ByteArray(1)
                return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
            }
        }
    }

    fun openFile(path: String): OpenFile = OpenFile(path)
}
