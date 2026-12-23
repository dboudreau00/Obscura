package dev.obscura.crypto

import java.io.File

/**
 * The Kotlin leg of the live interop check (`tools/interop.mjs`).
 *
 * The vector fixtures are all produced by the TypeScript reference, so they can only ever prove this implementation
 * *reads* what the reference writes. This is the other direction, on a folder that C# created and TypeScript has
 * written into since: three implementations, one vault, no fixture in between.
 *
 * After the first leg the script drops in a copy of one object under the name a sync tool gives a conflict, so the
 * folder it sits in has one entry that nobody can read.
 */
internal fun runInterop(dir: File): Int {
    var failed = 0
    fun check(name: String, expected: Any?, actual: Any?) {
        if (expected == actual) {
            println("  PASS  $name")
        } else {
            failed++
            println("  FAIL  $name\n        expected: $expected\n        actual:   $actual")
        }
    }

    println("live interop: ${dir.absolutePath}")
    val backend = FileSystemBackend(dir)
    // Typed the way the keyboard sends it. TypeScript set it as the same characters, and both store NFKC.
    val vault = ObscuraVault.unlockWithPassword(backend, "caf\u00B2 \u00BD 1234")
    if (vault == null) {
        println("  FAIL  could not unlock the interop vault with the password the TypeScript leg set")
        return 1
    }
    println("  PASS  unlocked ${vault.vaultId} with the password TypeScript set")
    check("the first password no longer opens it", null, ObscuraVault.unlockWithPassword(backend, "correct horse battery staple"))

    val trashed = Trash.list(vault)
    check("the trash holds what TypeScript put there", listOf("Trash me/typescript.txt"), trashed.map { it.originalPath })
    trashed.forEach { check("restored from the trash", it.originalPath, Trash.restore(vault, it.id)) }

    for ((path, text) in linkedMapOf(
        "notes.txt" to "written by the C# desktop implementation",
        "Photos/2026/from-typescript.txt" to "written by the TypeScript reference",
        "Trash me/csharp.txt" to "trashed by csharp",
        "Trash me/typescript.txt" to "trashed by typescript",
        "clash.txt" to "one",
        "clash (2).txt" to "two",
    )) {
        check(path, text, if (vault.exists(path)) vault.text(path) else "(missing)")
    }
    val sink = PatternOutput()
    vault.readTo("Big/stream.bin", sink)
    check("Big/stream.bin, streamed", 3_000_000L to true, sink.written to sink.matches)

    fun unreadable(folder: String): Int = vault.listDetailed(folder).let { listing ->
        listing.unreadable.size + listing.entries.filter { it.isDirectory }.sumOf { unreadable("$folder/${it.name}") }
    }
    check("entries that cannot be read", 1, unreadable(""))

    vault.write("Photos/2026/from-kotlin.txt", "round trip")
    check("the third file called clash.txt", "clash (3).txt", vault.write("clash.txt", "three", IfExists.RENAME))
    vault.write("Trash me/kotlin.txt", "trashed by kotlin")
    Trash.move(vault, "Trash me/kotlin.txt")

    // The sealed key backup, last sealed by TypeScript. If this opens, the seal is one cross-implementation format
    // rather than three that happen to share a filename. Sealed again here, so that C# reads a Kotlin one too.
    val cost = ObscuraVault.Argon2Profile(1024, 1, 1)
    val sealed = VaultExporter.openKeyBackup(File(dir, "sealed-key-backup.json").readText(), passphrase = "seal me")
    check("the sealed key backup opens", vault.vaultId, VaultManifest.parse(sealed).vaultId)
    File(dir, "sealed-by-kotlin.json").writeText(VaultExporter.sealedKeyBackup(vault, passphrase = "seal me", profile = cost))

    // A decomposed o-umlaut. The C# leg types the composed one.
    Keyring.changePassword(vault, "caf\u00B2 \u00BD 1234", "Gro\u0308\u00DFe 7", cost)
    println("  PASS  wrote, trashed, re-sealed and changed the password")
    return failed
}
