package dev.obscura.crypto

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

    /** Vault bookkeeping. Never exported — see [export]. */
    private const val INTERNAL_DIR = ".obscura"

    data class Failure(val path: String, val reason: String)

    data class Summary(
        val files: Int,
        val directories: Int,
        val bytes: Long,
        val failures: List<Failure>,
    )

    /**
     * Decrypt a whole vault into [out] as a ZIP.
     *
     * Failures are collected rather than thrown: an export is most often reached for when something
     * is already wrong, and one unreadable file must not cost the user the other nine hundred. The
     * summary says exactly which ones did not make it.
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

            fun walk(path: String) {
                for (entry in vault.list(path)) {
                    if (path.isEmpty() && entry.name == INTERNAL_DIR) continue
                    val child = if (path.isEmpty()) entry.name else "$path/${entry.name}"

                    if (entry.isDirectory) {
                        directories++
                        zip.putNextEntry(storedEntry("$child/", ByteArray(0)))
                        zip.closeEntry()
                        walk(child)
                        continue
                    }

                    val data = try {
                        vault.readFile(child)
                    } catch (error: Exception) {
                        failures += Failure(child, error.message ?: "could not be decrypted")
                        continue
                    }

                    zip.putNextEntry(storedEntry(child, data))
                    zip.write(data)
                    zip.closeEntry()
                    files++
                    bytes += data.size
                    onProgress(child, files)
                }
            }

            walk(root)
        }

        return Summary(files, directories, bytes, failures)
    }

    /**
     * STORED entries must carry their size and CRC up front — the JDK will not compute them for you
     * when compression is off, and omitting them throws rather than producing a broken archive.
     */
    private fun storedEntry(name: String, data: ByteArray): ZipEntry =
        ZipEntry(name).apply {
            method = ZipEntry.STORED
            size = data.size.toLong()
            compressedSize = data.size.toLong()
            crc = CRC32().apply { update(data) }.value
        }

    /**
     * Serialise the vault manifest for offline storage.
     *
     * What this contains is the wrapped master key — the same bytes already sitting in the storage
     * provider's copy of the manifest. Not plaintext and not a key, but it *is* the ciphertext an
     * offline password-guessing attack would run against, which is what the embedded readme says in
     * as many words.
     */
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
     * Seal a key backup under a passphrase or the recovery secret.
     *
     * Mirrors `createKeyBackup` in the TypeScript implementation, including the AAD, so a backup
     * sealed on a desktop opens on a phone.
     */
    fun sealedKeyBackup(
        vault: ObscuraVault,
        passphrase: String? = null,
        recoverySecret: ByteArray? = null,
        profile: ObscuraVault.Argon2Profile = EXPORT_ARGON2,
        nowIso: String = isoNow(),
    ): String {
        val raw = String(vault.backend.get(VaultManifest.MANIFEST_PATH), Charsets.UTF_8).trim()
        VaultManifest.parse(raw)

        val salt = ObscuraCrypto.randomBytes(32)
        val nonce = ObscuraCrypto.randomBytes(12)
        val aad = "obscura/v1/keybackup|${vault.manifest.vaultId}".toByteArray(Charsets.UTF_8)

        val protection: String
        val kdfJson: String
        val key: ByteArray
        when {
            recoverySecret != null -> {
                require(recoverySecret.size == 32) { "a recovery secret is 32 bytes" }
                protection = "phrase"
                key = ObscuraCrypto.hkdfSha256(recoverySecret, salt, "obscura/v1/keybackup")
                kdfJson = "{ \"alg\": \"hkdf-sha256\", \"salt\": ${ObscuraJson.quote(ObscuraCrypto.toB64u(salt))} }"
            }
            passphrase != null -> {
                protection = "password"
                key = ObscuraCrypto.deriveKekFromPassword(
                    passphrase, salt, profile.memoryKiB, profile.iterations, profile.parallelism,
                )
                kdfJson = "{ \"alg\": \"argon2id\", \"m\": ${profile.memoryKiB}, \"t\": ${profile.iterations}, " +
                    "\"p\": ${profile.parallelism}, \"salt\": ${ObscuraJson.quote(ObscuraCrypto.toB64u(salt))} }"
            }
            else -> throw IllegalArgumentException("sealing needs a passphrase or a recovery secret")
        }

        val ciphertext = try {
            ObscuraCrypto.aesGcmSeal(key, nonce, raw.toByteArray(Charsets.UTF_8), aad)
        } finally {
            key.fill(0)
        }

        return buildString {
            append("{\n")
            append("  \"format\": \"obscura-key-backup\",\n")
            append("  \"version\": 2,\n")
            append("  \"exportedAt\": ${ObscuraJson.quote(nowIso)},\n")
            append("  \"vaultId\": ${ObscuraJson.quote(vault.manifest.vaultId)},\n")
            append("  \"sealed\": {\n")
            append("    \"protection\": ${ObscuraJson.quote(protection)},\n")
            append("    \"kdf\": $kdfJson,\n")
            append("    \"nonce\": ${ObscuraJson.quote(ObscuraCrypto.toB64u(nonce))},\n")
            append("    \"ciphertext\": ${ObscuraJson.quote(ObscuraCrypto.toB64u(ciphertext))}\n")
            append("  },\n")
            append("  \"readme\": [\n")
            append(SEALED_README.joinToString(",\n") { "    " + ObscuraJson.quote(it) })
            append("\n  ]\n")
            append("}\n")
        }
    }

    /**
     * Recover the manifest JSON from a key backup, sealed or not.
     *
     * Failures are deliberately indistinguishable: a wrong passphrase, a wrong phrase, and a
     * damaged file all raise the same thing. Telling them apart would hand an attacker a free oracle
     * on a file they are already attacking offline.
     */
    fun openKeyBackup(
        json: String,
        passphrase: String? = null,
        recoverySecret: ByteArray? = null,
    ): String {
        val root = ObscuraJson.parseObject(json)
        require(root["format"] == "obscura-key-backup") { "that file is not an Obscura key backup" }

        @Suppress("UNCHECKED_CAST")
        val sealed = root["sealed"] as? Map<String, Any?>
            // Unsealed: lift the manifest out of the text verbatim rather than re-serialising the
            // parsed object. The parser ignores fields it does not need, so rebuilding would quietly
            // drop them — and a restored manifest missing a field another implementation expects is
            // a backup that looks fine right up to the moment it is needed.
            ?: return extractEmbedded(json, "manifest")

        @Suppress("UNCHECKED_CAST")
        val kdf = sealed["kdf"] as? Map<String, Any?> ?: error("this key backup is sealed but incomplete")
        val salt = ObscuraCrypto.fromB64u(kdf["salt"] as String)

        val key = when (kdf["alg"]) {
            "hkdf-sha256" -> {
                val secret = recoverySecret ?: error("this key backup needs your recovery phrase")
                ObscuraCrypto.hkdfSha256(secret, salt, "obscura/v1/keybackup")
            }
            "argon2id" -> {
                val pass = passphrase ?: error("this key backup needs its passphrase")
                // Cost comes from the file, not this build: a backup written at 512 MiB must open
                // even if the default changes later. Within bounds, though — a key backup is a file
                // people are told to save, move between machines, and open, which makes "whatever
                // the file says" a way to hand someone a document that kills the app opening it.
                val m = (kdf["m"] as Number).toInt()
                val t = (kdf["t"] as Number).toInt()
                val p = (kdf["p"] as Number).toInt()
                VaultManifest.assertArgon2Params(m, t, p, "this key backup")
                ObscuraCrypto.deriveKekFromPassword(pass, salt, m, t, p)
            }
            else -> error("this key backup is sealed in a way this version does not understand")
        }

        return try {
            String(
                ObscuraCrypto.aesGcmOpen(
                    key,
                    ObscuraCrypto.fromB64u(sealed["nonce"] as String),
                    ObscuraCrypto.fromB64u(sealed["ciphertext"] as String),
                    "obscura/v1/keybackup|${root["vaultId"]}".toByteArray(Charsets.UTF_8),
                ),
                Charsets.UTF_8,
            )
        } catch (_: Exception) {
            throw IllegalArgumentException(
                "could not open this key backup — wrong credential, or the file is damaged",
            )
        } finally {
            key.fill(0)
        }
    }

    /**
     * Pull an embedded JSON object out by brace matching.
     *
     * Strings are tracked so a brace inside a base64 value — or an escaped quote — cannot end the
     * object early.
     */
    private fun extractEmbedded(json: String, field: String): String {
        val at = json.indexOf("\"$field\"")
        require(at >= 0) { "this key backup contains no $field" }
        val start = json.indexOf('{', at)
        require(start >= 0) { "this key backup contains no $field" }

        var depth = 0
        var inString = false
        var escaped = false
        for (i in start until json.length) {
            val ch = json[i]
            when {
                escaped -> escaped = false
                ch == '\\' && inString -> escaped = true
                ch == '"' -> inString = !inString
                inString -> Unit
                ch == '{' -> depth++
                ch == '}' -> {
                    depth--
                    if (depth == 0) return json.substring(start, i + 1)
                }
            }
        }
        throw IllegalArgumentException("this key backup has no balanced $field object")
    }

    private val SEALED_README = listOf(
        "This file restores access to an Obscura vault whose manifest has been lost. It is useless " +
            "without the encrypted files themselves, which live in your storage provider.",
        "It does NOT contain your files, your password, or your key in readable form.",
        "This copy is sealed. Opening it costs roughly half a gigabyte of memory and several seconds " +
            "per attempt, which is what makes guessing it impractical rather than merely slow.",
        "To use it: open it in Obscura with the same passphrase or recovery phrase, and it will " +
            "restore the vault manifest to your storage folder.",
    )

    fun keyBackup(vault: ObscuraVault, nowIso: String = isoNow()): String {
        // The *raw* manifest bytes are embedded, not a re-serialisation of the parsed object.
        //
        // The parser deliberately ignores fields it does not need — `createdAt` on each wrap, for
        // one — so rebuilding the JSON from it would quietly drop them. A restored manifest missing
        // a field the TypeScript parser expects is a backup that looks fine right up to the moment
        // it is needed, which is the exact failure this file exists to prevent.
        val raw = String(vault.backend.get(VaultManifest.MANIFEST_PATH), Charsets.UTF_8).trim()
        // Parsed once as a guard: an unreadable manifest must fail here, not on restore.
        VaultManifest.parse(raw)

        return buildString {
            append("{\n")
            append("  \"format\": \"obscura-key-backup\",\n")
            append("  \"version\": 1,\n")
            append("  \"exportedAt\": ${ObscuraJson.quote(nowIso)},\n")
            append("  \"vaultId\": ${ObscuraJson.quote(vault.manifest.vaultId)},\n")
            append("  \"manifest\": ")
            append(raw.prependIndent("  ").trimStart())
            append(",\n")
            append("  \"readme\": [\n")
            append(README.joinToString(",\n") { "    " + ObscuraJson.quote(it) })
            append("\n  ]\n")
            append("}\n")
        }
    }

    private val README = listOf(
        "This file restores access to an Obscura vault whose manifest has been lost. It is useless " +
            "without the encrypted files themselves, which live in your storage provider.",
        "It does NOT contain your files, your password, or your key in readable form. It contains " +
            "your master key encrypted under each of your unlock methods.",
        "It IS worth protecting: someone holding this file can try passwords against it offline, " +
            "as fast as their hardware allows, with no rate limit. Store it the way you would store " +
            "the vault.",
        "To use it: put this file back as the vault manifest in your storage folder, then unlock " +
            "normally with your password or recovery phrase.",
    )

    private fun isoNow(): String =
        java.time.Instant.now().toString().substringBefore('.') + "Z"
}
