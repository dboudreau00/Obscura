package dev.obscura.crypto

import java.io.IOException
import java.io.OutputStream
import java.util.zip.CRC32
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

/**
 * Getting data back out.
 *
 * An encrypted vault whose only reader is the app that wrote it is a trap, not a safe — and on a
 * phone that matters more than anywhere else, because the phone is the thing most likely to be
 * lost, broken, or replaced. Two exports, answering different questions:
 *
 * - [export] writes the **decrypted** contents to a ZIP: "I want my files back, in a form anything
 *   can read". The answer to a bug, a dead device, or this project being abandoned.
 * - [keyBackup] writes the **manifest**: wrapped keys and the vault id, no plaintext. The answer to
 *   the one failure that otherwise destroys a vault whose ciphertext is completely intact — the
 *   manifest object going missing from storage.
 *
 * The counterpart of `packages/crypto-core/src/exporter.ts`. It does not have to agree with it
 * byte-for-byte the way the vault format does — a ZIP is a ZIP — so this side uses the JDK's
 * `ZipOutputStream` rather than reimplementing the container. What it does share is the *rules*:
 * stored, not deflated; trash excluded; one unreadable file does not abandon the export.
 */
object VaultExporter {

    /** Files up to this size are decrypted in one piece. Larger ones are read twice instead. */
    private const val BUFFERED = 4 * 1024 * 1024

    data class Summary(
        val files: Int,
        val directories: Int,
        val bytes: Long,
        val failures: List<Failure>,
    )

    /**
     * Decrypt a whole vault into [out] as a ZIP, and close it.
     *
     * Failures are collected rather than thrown: an export is most often reached for when something
     * is already wrong, and one unreadable file, folder or name must not cost the user the other nine
     * hundred. The summary says exactly which ones did not make it. Losing the vault itself halfway is
     * different. A lock or a missing folder throws, because an archive that ends there opens cleanly and
     * looks complete.
     *
     * `.obscura` is skipped. Exporting it would put the *trash* — files the user deliberately
     * deleted — into an archive they are likely to hand to somebody else. That is a privacy bug, not
     * a completeness win.
     *
     * Blocking, like everything else in this module. `:app` wraps it in `Dispatchers.IO`.
     */
    fun export(
        vault: ObscuraVault,
        out: OutputStream,
        root: String = "",
        onProgress: (path: String, filesDone: Int) -> Unit = { _, _ -> },
    ): Summary {
        var files = 0
        var directories = 0
        var bytes = 0L
        val failures = mutableListOf<Failure>()

        ZipOutputStream(out.buffered()).use { zip ->
            // Stored, not deflated: encrypted media is already incompressible, so deflate would
            // spend a phone's battery to save nothing.
            zip.setMethod(ZipOutputStream.STORED)

            fun walk(path: String, top: Boolean) {
                val listing = try {
                    vault.listDetailed(path)
                } catch (error: Exception) {
                    if (top || !Trash.isFileProblem(error)) throw error
                    failures += Failure("$path/", error.message ?: "could not be opened")
                    return
                }
                val prefix = if (path.isEmpty()) "" else "$path/"
                listing.unreadable.forEach { failures += Failure(prefix + it, "Its name could not be read.") }

                for (entry in listing.entries) {
                    if (path.isEmpty() && entry.name == ObscuraVault.INTERNAL_FOLDER) continue
                    val child = prefix + entry.name

                    if (entry.isDirectory) {
                        directories++
                        zip.putNextEntry(storedEntry("$child/", 0, 0))
                        zip.closeEntry()
                        walk(child, top = false)
                        continue
                    }

                    // Decrypted completely before the archive hears of it. An entry cannot be taken back, so a file
                    // that turns out damaged near its end would sit in the archive cut short, looking whole. A
                    // stored entry needs its checksum up front in any case.
                    val checksum = Checksum()
                    var data: ByteArray? = null
                    try {
                        if (entry.size != null && entry.size <= BUFFERED) {
                            data = vault.readFile(child).also { checksum.write(it) }
                        } else {
                            vault.readTo(child, checksum)
                        }
                    } catch (error: Exception) {
                        if (!Trash.isFileProblem(error)) throw error
                        failures += Failure(child, error.message ?: "could not be decrypted")
                        continue
                    }

                    zip.putNextEntry(storedEntry(child, checksum.size, checksum.value))
                    if (data != null) zip.write(data) else vault.readTo(child, zip)
                    zip.closeEntry()
                    files++
                    bytes += checksum.size
                    onProgress(child, files)
                }
            }

            walk(root, top = true)
        }

        return Summary(files, directories, bytes, failures)
    }

    /** Counts and sums what is written to it, and keeps none of it. */
    private class Checksum : OutputStream() {
        private val crc = CRC32()
        var size = 0L
            private set
        val value: Long get() = crc.value

        override fun write(b: Int) = write(byteArrayOf(b.toByte()))

        override fun write(b: ByteArray, off: Int, len: Int) {
            crc.update(b, off, len)
            size += len
        }
    }

    /**
     * STORED entries must carry their size and CRC up front — the JDK will not compute them for you
     * when compression is off, and omitting them throws rather than producing a broken archive.
     */
    private fun storedEntry(name: String, length: Long, checksum: Long): ZipEntry =
        ZipEntry(name).apply {
            method = ZipEntry.STORED
            size = length
            compressedSize = length
            crc = checksum
        }

    // ── key backup ──────────────────────────────────────────────────────────────────────────────

    /**
     * Argon2id cost for a sealed key backup: 512 MiB, deliberately painful.
     *
     * The whole answer to "rate limit the key file" is that you cannot. Once someone holds a copy
     * they attack it offline at their hardware's speed, and no counter is in their way. The only
     * lever is the cost of one guess, and a key backup — opened approximately never — can afford a
     * cost the vault's interactive wrap cannot.
     *
     * Must match ARGON2_EXPORT in packages/crypto-core/src/types.ts.
     */
    val EXPORT_ARGON2 = ObscuraVault.Argon2Profile(524288, 4, 1)

    /**
     * The same on a phone: 64 MiB and eight passes.
     *
     * A phone gives an app a few hundred megabytes in all, so the cost above does not fit and closed the app. This is
     * four times the work of the phone's own password wrap, and a few seconds. The cost is stored in the file, so
     * every client opens it.
     */
    val PHONE_EXPORT_ARGON2 = ObscuraVault.Argon2Profile(65536, 8, 1)

    private const val BACKUP_FORMAT = "obscura-key-backup"

    private fun backupAad(vaultId: String?) = "obscura/v1/keybackup|$vaultId".toByteArray(Charsets.UTF_8)

    /**
     * The manifest to back up: the one in storage, which another device may have changed since the unlock. When that
     * one is missing or damaged the copy in memory is the best there is, and this is exactly the moment someone
     * needs it.
     */
    private fun manifestText(vault: ObscuraVault): String = try {
        vault.storedManifest().rawJson
    } catch (_: ObscuraException) {
        vault.manifest.rawJson
    } catch (_: IOException) {
        vault.manifest.rawJson
    }.trim()

    private fun write(vault: ObscuraVault, version: Int, field: String, content: Any?, readme: List<String>): String =
        ObscuraJson.write(
            linkedMapOf(
                "format" to BACKUP_FORMAT,
                "version" to version,
                "exportedAt" to ObscuraVault.timestamp(),
                "vaultId" to vault.vaultId,
                field to content,
                "readme" to readme,
            ),
        ) + "\n"

    /**
     * Serialise the vault manifest for offline storage, readable by anyone.
     *
     * What this contains is the wrapped master key — the same bytes already sitting in the storage
     * provider's copy of the manifest. Not plaintext and not a key, but it *is* the ciphertext an
     * offline password-guessing attack would run against, which is what the embedded readme says in
     * as many words.
     *
     * The stored document is embedded with every field it has, including those the manifest parser ignores.
     */
    fun keyBackup(vault: ObscuraVault): String = write(
        vault, 1, "manifest", ObscuraJson.parseObject(manifestText(vault)),
        listOf(
            README_PURPOSE,
            "It does NOT contain your files, your password, or your key in readable form. It contains " +
                "your master key encrypted under each of your unlock methods.",
            "It IS worth protecting: someone holding this file can try passwords against it offline, " +
                "as fast as their hardware allows, with no rate limit. Store it the way you would store " +
                "the vault.",
            README_USE,
        ),
    )

    /**
     * Seal a key backup under a passphrase or the recovery secret.
     *
     * Mirrors `createKeyBackup` in the TypeScript implementation, including the AAD, so a backup
     * sealed on a desktop opens on a phone, as far as the phone has the memory for it.
     */
    fun sealedKeyBackup(
        vault: ObscuraVault,
        passphrase: String? = null,
        recoverySecret: ByteArray? = null,
        profile: ObscuraVault.Argon2Profile = EXPORT_ARGON2,
    ): String {
        val salt = ObscuraCrypto.randomBytes(32)
        val nonce = ObscuraCrypto.randomBytes(12)

        val protection: String
        val explanation: String
        val kdf: Map<String, Any?>
        val key: ByteArray
        when {
            recoverySecret != null -> {
                require(recoverySecret.size == 32) { "a recovery secret is 32 bytes" }
                protection = "phrase"
                explanation = "This copy is sealed with your recovery phrase. There is no password to guess, and " +
                    "without the phrase nothing opens it."
                key = ObscuraCrypto.hkdfSha256(recoverySecret, salt, "obscura/v1/keybackup")
                kdf = mapOf("alg" to "hkdf-sha256", "salt" to ObscuraCrypto.toB64u(salt))
            }
            passphrase != null -> {
                protection = "password"
                explanation = "This copy is sealed with a passphrase. Opening it takes ${maxOf(1, profile.memoryKiB / 1024)} MB " +
                    "of memory and several seconds per attempt, which is what makes guessing it impractical rather than " +
                    "merely slow."
                key = ObscuraCrypto.deriveKekFromPassword(
                    passphrase, salt, profile.memoryKiB, profile.iterations, profile.parallelism,
                )
                kdf = mapOf(
                    "alg" to "argon2id",
                    "m" to profile.memoryKiB,
                    "t" to profile.iterations,
                    "p" to profile.parallelism,
                    "salt" to ObscuraCrypto.toB64u(salt),
                )
            }
            else -> throw IllegalArgumentException("sealing needs a passphrase or a recovery secret")
        }

        val ciphertext = try {
            ObscuraCrypto.aesGcmSeal(key, nonce, manifestText(vault).toByteArray(Charsets.UTF_8), backupAad(vault.vaultId))
        } finally {
            key.fill(0)
        }

        return write(
            vault, 2, "sealed",
            mapOf(
                "protection" to protection,
                "kdf" to kdf,
                "nonce" to ObscuraCrypto.toB64u(nonce),
                "ciphertext" to ObscuraCrypto.toB64u(ciphertext),
            ),
            listOf(
                README_PURPOSE,
                "It does NOT contain your files, your password, or your key in readable form.",
                explanation,
                README_USE,
            ),
        )
    }

    /** What a key backup needs before it opens, so that the app can ask for the right thing. */
    enum class Protection { NONE, PASSPHRASE, RECOVERY_PHRASE }

    fun protectionOf(json: String): Protection = readBackup(json) { root ->
        val sealed = root["sealed"] as? Map<*, *> ?: return@readBackup Protection.NONE
        when ((sealed["kdf"] as? Map<*, *>)?.get("alg")) {
            "argon2id" -> Protection.PASSPHRASE
            "hkdf-sha256" -> Protection.RECOVERY_PHRASE
            else -> throw ObscuraException("This key backup is sealed in a way this version does not know. Update Obscura.")
        }
    }

    /**
     * Recover the manifest JSON from a key backup, sealed or not, checked like any other manifest.
     *
     * A wrong passphrase, a wrong phrase and a changed file all raise the same error. Telling them apart would hand
     * an attacker a free oracle on a file they are already attacking offline.
     *
     * To put the result back use [ObscuraVault.restoreWithPassword] or [ObscuraVault.restoreWithRecovery]. They check
     * that it fits the files it is meant for.
     */
    fun openKeyBackup(json: String, passphrase: String? = null, recoverySecret: ByteArray? = null): String {
        val protection = protectionOf(json)
        return readBackup(json) { root ->
            val manifest = when (protection) {
                Protection.NONE -> ObscuraJson.write(root["manifest"] ?: throw ObscuraException("This key backup is empty."))
                else -> unseal(root, root["sealed"] as Map<*, *>, protection, passphrase, recoverySecret)
            }
            VaultManifest.parse(manifest)
            manifest
        }
    }

    private fun unseal(
        root: Map<String, Any?>, sealed: Map<*, *>, protection: Protection, passphrase: String?, recoverySecret: ByteArray?,
    ): String {
        val kdf = sealed["kdf"] as Map<*, *>
        val salt = ObscuraCrypto.fromB64u(kdf["salt"] as String)
        val key = if (protection == Protection.RECOVERY_PHRASE) {
            val secret = recoverySecret ?: throw ObscuraException("This key backup needs the recovery phrase it was sealed with.")
            ObscuraCrypto.hkdfSha256(secret, salt, "obscura/v1/keybackup")
        } else {
            val pass = passphrase ?: throw ObscuraException("This key backup needs the passphrase it was sealed with.")
            // Cost comes from the file, not this build: a backup written at 512 MiB must open
            // even if the default changes later. Within bounds, though — a key backup is a file
            // people are told to save, move between machines, and open, which makes "whatever
            // the file says" a way to hand someone a document that kills the app opening it.
            val (m, t, p) = listOf("m", "t", "p").map { (kdf[it] as Number).toInt() }
            VaultManifest.assertArgon2Params(m, t, p, "This key backup")
            try {
                ObscuraCrypto.deriveKekFromPassword(pass, salt, m, t, p)
            } catch (_: NotEnoughMemoryException) {
                throw NotEnoughMemoryException(
                    m,
                    "This key backup needs ${m / 1024} MB of memory to open, more than this device gives an app. " +
                        "Open it on a computer, or use one that is sealed with your recovery phrase.",
                )
            }
        }

        return try {
            String(
                ObscuraCrypto.aesGcmOpen(
                    key,
                    ObscuraCrypto.fromB64u(sealed["nonce"] as String),
                    ObscuraCrypto.fromB64u(sealed["ciphertext"] as String),
                    backupAad(root["vaultId"] as? String),
                ),
                Charsets.UTF_8,
            )
        } catch (_: IntegrityException) {
            throw ObscuraException(
                if (protection == Protection.PASSPHRASE) "That passphrase does not open this key backup, or the file was changed."
                else "That recovery phrase does not open this key backup, or the file was changed.",
            )
        } finally {
            key.fill(0)
        }
    }

    private fun <T> readBackup(json: String, read: (Map<String, Any?>) -> T): T {
        val root = try {
            ObscuraJson.parseObject(json.trimStart('\uFEFF'))
        } catch (_: ObscuraJson.JsonException) {
            null
        }
        if (root?.get("format") != BACKUP_FORMAT) throw ObscuraException("This file is not an Obscura key backup.")
        return try {
            read(root)
        } catch (error: ObscuraException) {
            throw error
        } catch (error: Exception) {
            // A field that is missing or of the wrong type.
            throw ObscuraException("This key backup is damaged. Try another copy of it.", error)
        }
    }

    private const val README_PURPOSE =
        "This file restores access to an Obscura vault whose manifest (vault.obscura.json) has been lost or damaged. It is " +
            "useless without the encrypted files themselves, which live in your storage folder."

    private const val README_USE =
        "To use it: choose the storage folder in Obscura and restore this key backup. Obscura checks that it belongs to the " +
            "files in that folder, puts the manifest back, and opens the vault with your password or recovery phrase."
}
