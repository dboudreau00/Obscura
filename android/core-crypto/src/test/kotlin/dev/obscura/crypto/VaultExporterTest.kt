package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.util.zip.ZipInputStream

/**
 * The escape hatch, exercised.
 *
 * The export is the thing a user reaches for when something has already gone wrong, so "it
 * compiles" is a particularly bad standard here. These checks open the archive with the JDK's own
 * reader, confirm the bytes survived the round trip, and — the one that matters most — confirm the
 * trash did *not* come along.
 */

private var expPassed = 0
private var expFailed = 0

private fun expOk(name: String, condition: Boolean, detail: String = "") {
    if (condition) {
        expPassed++
        println("  PASS  $name")
    } else {
        expFailed++
        println("  FAIL  $name${if (detail.isEmpty()) "" else " — $detail"}")
    }
}

/**
 * Pull the embedded manifest object out of a key backup by brace matching.
 *
 * What a restore tool does. Strings are tracked so a brace inside a base64 value — or an escaped
 * quote — cannot end the object early.
 */
private fun extractManifestText(backup: String): String {
    val start = backup.indexOf("\"manifest\"").let { backup.indexOf('{', it) }
    var depth = 0
    var inString = false
    var escaped = false
    for (i in start until backup.length) {
        val ch = backup[i]
        when {
            escaped -> escaped = false
            ch == '\\' && inString -> escaped = true
            ch == '"' -> inString = !inString
            inString -> Unit
            ch == '{' -> depth++
            ch == '}' -> {
                depth--
                if (depth == 0) return backup.substring(start, i + 1)
            }
        }
    }
    error("key backup has no balanced manifest object")
}

private fun readArchive(bytes: ByteArray): Map<String, ByteArray> {
    val out = LinkedHashMap<String, ByteArray>()
    ZipInputStream(ByteArrayInputStream(bytes)).use { zip ->
        while (true) {
            val entry = zip.nextEntry ?: break
            out[entry.name] = zip.readBytes()
            zip.closeEntry()
        }
    }
    return out
}

fun runVaultExporterChecks(): Int {
    expPassed = 0
    expFailed = 0
    println("\nVaultExporter")

    val backend = MemoryBackend()
    // Test-cost Argon2: this runs on every build, and 64 MiB per invocation is not a test.
    val created = ObscuraVault.create(backend, "correct horse battery staple", ObscuraVault.Argon2Profile(1024, 1, 1))
    val vault = created.vault

    val photo = ByteArray(3000) { ((it * 37 + 11) and 0xff).toByte() }
    vault.writeFile("notes.txt", "top level".toByteArray())
    vault.mkdirp("holiday/2019")
    vault.writeFile("holiday/2019/beach.jpg", photo)
    vault.writeFile("holiday/readme.md", "# trip".toByteArray())
    // Vault bookkeeping. The trash lives here, and an export must never leak deleted files into an
    // archive the user is likely to hand to somebody else.
    vault.mkdirp(".obscura/trash")
    vault.writeFile(".obscura/trash/deleted-thing", "the user deleted this".toByteArray())

    val buffer = ByteArrayOutputStream()
    val summary = VaultExporter.export(vault, buffer)
    val archive = readArchive(buffer.toByteArray())
    val files = archive.filterKeys { !it.endsWith("/") }

    expOk("summary counts files", summary.files == 3, "got ${summary.files}")
    expOk("summary counts directories", summary.directories == 2, "got ${summary.directories}")
    expOk("summary counts bytes", summary.bytes == (9L + 3000L + 6L), "got ${summary.bytes}")
    expOk("no failures", summary.failures.isEmpty(), summary.failures.toString())

    expOk(
        "every file is present",
        files.keys.sorted() == listOf("holiday/2019/beach.jpg", "holiday/readme.md", "notes.txt"),
        files.keys.sorted().toString(),
    )
    expOk("small file decrypts", files["notes.txt"]?.contentEquals("top level".toByteArray()) == true)
    expOk("multi-chunk file decrypts byte for byte", files["holiday/2019/beach.jpg"]?.contentEquals(photo) == true)
    expOk("directory entries are present", archive.keys.any { it == "holiday/" })
    expOk(
        "the trash is not exported",
        archive.keys.none { it.startsWith(".obscura") },
        archive.keys.toString(),
    )

    // Exporting one folder keeps vault-relative paths, so a partial export can be dropped back into
    // a vault without anyone having to work out where it came from.
    val partial = ByteArrayOutputStream()
    VaultExporter.export(vault, partial, root = "holiday")
    val partialFiles = readArchive(partial.toByteArray()).filterKeys { !it.endsWith("/") }
    expOk(
        "partial export keeps vault-relative paths",
        partialFiles.keys.sorted() == listOf("holiday/2019/beach.jpg", "holiday/readme.md"),
        partialFiles.keys.sorted().toString(),
    )

    // One unreadable file must not cost the user the other two: an export is most often reached for
    // when something is already wrong.
    val corrupt = MemoryBackend()
    for (path in backend.list("")) corrupt.put(path, backend.get(path))
    val damagedVault = ObscuraVault.unlockWithPassword(corrupt, "correct horse battery staple")!!
    val target = corrupt.list("d/").first { it.endsWith(".obs") && corrupt.stat(it)!! > 3000 }
    corrupt.put(target, corrupt.get(target).also { it[200] = (it[200].toInt() xor 0xff).toByte() })

    val partialOut = ByteArrayOutputStream()
    val damagedSummary = VaultExporter.export(damagedVault, partialOut)
    expOk(
        "a corrupt file is reported, not fatal",
        damagedSummary.files == 2 && damagedSummary.failures.size == 1,
        "files=${damagedSummary.files} failures=${damagedSummary.failures}",
    )
    expOk(
        "the archive still opens after a failure",
        readArchive(partialOut.toByteArray()).filterKeys { !it.endsWith("/") }.size == 2,
    )

    // ── key backup ───────────────────────────────────────────────────────────
    val backup = VaultExporter.keyBackup(vault)
    expOk("key backup parses as JSON", runCatching { ObscuraJson.parseObject(backup) }.isSuccess)
    val parsed = ObscuraJson.parseObject(backup)
    expOk("key backup declares its format", parsed["format"] == "obscura-key-backup")
    expOk("key backup names the vault", parsed["vaultId"] == vault.vaultId)
    expOk("key backup carries no readable password", !backup.contains("correct horse"))

    // The point of the file: the manifest is gone from storage, every encrypted byte is intact, and
    // the vault is unopenable until the backup is put back.
    @Suppress("UNCHECKED_CAST")
    val manifestJson = parsed["manifest"] as? Map<String, Any?>
    expOk("key backup embeds the manifest", manifestJson?.get("vaultId") == vault.vaultId)

    val orphaned = MemoryBackend()
    for (path in backend.list("")) orphaned.put(path, backend.get(path))
    orphaned.delete(VaultManifest.MANIFEST_PATH)
    expOk(
        "without the manifest the vault will not open",
        runCatching { ObscuraVault.unlockWithPassword(orphaned, "correct horse battery staple") }
            .getOrNull() == null,
    )
    // Lifted straight out of the backup text, the way a restore tool would: the embedded object is
    // the *raw* manifest, so this proves the bytes that went in are the bytes that come back —
    // including the fields the parser ignores and would have dropped on a re-serialisation.
    orphaned.put(
        VaultManifest.MANIFEST_PATH,
        extractManifestText(backup).toByteArray(Charsets.UTF_8),
    )
    val restored = runCatching { ObscuraVault.unlockWithPassword(orphaned, "correct horse battery staple") }
        .getOrNull()
    expOk("the backup restores access", restored != null)
    expOk(
        "restored vault reads its files",
        restored?.readFile("notes.txt")?.contentEquals("top level".toByteArray()) == true,
    )

    println("\npassed: $expPassed   failed: $expFailed")
    return expFailed
}
