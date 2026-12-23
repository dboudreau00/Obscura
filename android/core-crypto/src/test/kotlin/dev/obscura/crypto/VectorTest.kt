package dev.obscura.crypto

import org.json.JSONObject
import java.io.File

/**
 * Cross-implementation vector check.
 *
 * Loads the vectors produced by `npm run vectors -w @obscura/crypto-core` and asserts that this
 * Kotlin implementation reproduces them byte for byte. If this fails, an Android-written vault will
 * not open on the web — it is a release blocker, not a warning.
 *
 * Runs as a plain `main` so it works with a bare `kotlinc` + JDK, no Gradle or Android SDK needed.
 * Wire it into JUnit once the Gradle build is in place.
 *
 *   kotlinc … && java -cp … dev.obscura.crypto.VectorTestKt ../../packages/crypto-core/vectors
 */

private var passed = 0
private var failed = 0

private fun check(name: String, expected: String, actual: String) {
    if (expected == actual) {
        passed++
        println("  PASS  $name")
    } else {
        failed++
        println("  FAIL  $name")
        println("        expected: $expected")
        println("        actual:   $actual")
    }
}

private fun checkTrue(name: String, condition: Boolean) {
    if (condition) {
        passed++
        println("  PASS  $name")
    } else {
        failed++
        println("  FAIL  $name")
    }
}

private fun load(dir: File, name: String): JSONObject =
    JSONObject(File(dir, name).readText(Charsets.UTF_8))

/**
 * Runs every vector and returns the number of failures.
 *
 * Split out from [main] so JUnit can assert on the result instead of the process exit code.
 */
fun runVectors(vectorDir: File): Int {
    passed = 0
    failed = 0
    require(vectorDir.isDirectory) { "vector directory not found: ${vectorDir.absolutePath}" }
    println("OBSCURA-1 cross-implementation vectors — ${vectorDir.absolutePath}\n")

    // ── Key wrapping ─────────────────────────────────────────────────────────
    println("keywrap.json")
    val keywrap = load(vectorDir, "keywrap.json")
    val masterKey = ObscuraCrypto.MasterKey(ObscuraCrypto.fromHex(keywrap.getString("masterKeyHex")))
    val vaultId = keywrap.getString("vaultId")
    val kdfSalt = ObscuraCrypto.fromHex(keywrap.getString("saltHex"))

    val kdfCases = keywrap.getJSONArray("cases")
    for (i in 0 until kdfCases.length()) {
        val case = kdfCases.getJSONObject(i)
        val actual = when (case.getString("method")) {
            "password" -> {
                val params = case.getJSONObject("params")
                ObscuraCrypto.deriveKekFromPassword(
                    case.getString("password"),
                    kdfSalt,
                    params.getInt("m"),
                    params.getInt("t"),
                    params.getInt("p"),
                )
            }
            "recovery" -> ObscuraCrypto.deriveKekFromRecovery(
                ObscuraCrypto.fromHex(case.getString("secretHex")), kdfSalt,
            )
            "passkey" -> ObscuraCrypto.deriveKekFromPrf(
                ObscuraCrypto.fromHex(case.getString("secretHex")), kdfSalt,
            )
            else -> error("unknown method")
        }
        check(case.getString("name"), case.getString("kekHex"), ObscuraCrypto.toHex(actual))
    }

    val seal = keywrap.getJSONObject("seal")
    val sealed = ObscuraCrypto.sealMasterKey(
        masterKey,
        ObscuraCrypto.fromHex(seal.getString("kekHex")),
        ObscuraCrypto.fromHex(seal.getString("nonceHex")),
        vaultId,
        seal.getString("wrapId"),
        seal.getString("wrapType"),
    )
    check("master key seal", seal.getString("ciphertextHex"), ObscuraCrypto.toHex(sealed))

    val opened = ObscuraCrypto.openMasterKey(
        ObscuraCrypto.fromHex(seal.getString("kekHex")),
        ObscuraCrypto.fromHex(seal.getString("nonceHex")),
        ObscuraCrypto.fromHex(seal.getString("ciphertextHex")),
        vaultId,
        seal.getString("wrapId"),
        seal.getString("wrapType"),
    )
    check("master key unseal", keywrap.getString("masterKeyHex"), ObscuraCrypto.toHex(opened.raw))

    // A wrap must not be liftable into a different vault.
    checkTrue(
        "seal rejects a foreign vaultId",
        runCatching {
            ObscuraCrypto.openMasterKey(
                ObscuraCrypto.fromHex(seal.getString("kekHex")),
                ObscuraCrypto.fromHex(seal.getString("nonceHex")),
                ObscuraCrypto.fromHex(seal.getString("ciphertextHex")),
                "vlt_someoneelse",
                seal.getString("wrapId"),
                seal.getString("wrapType"),
            )
        }.isFailure,
    )

    // ── Content ──────────────────────────────────────────────────────────────
    println("\ncontent.json")
    val content = load(vectorDir, "content.json")
    val contentKey = ObscuraCrypto.MasterKey(ObscuraCrypto.fromHex(content.getString("masterKeyHex")))
    val contentVaultId = content.getString("vaultId")
    val chunkSize = content.getInt("chunkSize")
    val fixed = content.getJSONObject("fixed")
    val fileKey = ObscuraCrypto.fromHex(fixed.getString("fileKeyHex"))
    val nonceSeed = ObscuraCrypto.fromHex(fixed.getString("nonceSeedHex"))
    val headerNonce = ObscuraCrypto.fromHex(fixed.getString("headerNonceHex"))

    val contentCases = content.getJSONArray("cases")
    for (i in 0 until contentCases.length()) {
        val case = contentCases.getJSONObject(i)
        val plaintext = ObscuraCrypto.fromHex(case.getString("plaintextHex"))
        val ciphertext = ObscuraCrypto.encryptContent(
            contentKey.encKey, contentVaultId, plaintext, chunkSize, fileKey, nonceSeed, headerNonce,
        )
        check("encrypt: ${case.getString("name")}", case.getString("ciphertextHex"), ObscuraCrypto.toHex(ciphertext))

        val roundTrip = ObscuraCrypto.decryptContent(
            contentKey.encKey, contentVaultId, ObscuraCrypto.fromHex(case.getString("ciphertextHex")),
        )
        check("decrypt: ${case.getString("name")}", case.getString("plaintextHex"), ObscuraCrypto.toHex(roundTrip))
    }

    // Tampering must be detected, not silently produce wrong plaintext.
    val sampleCt = ObscuraCrypto.fromHex(contentCases.getJSONObject(5).getString("ciphertextHex"))
    val tampered = sampleCt.copyOf().also { it[it.size - 1] = (it[it.size - 1].toInt() xor 1).toByte() }
    checkTrue(
        "tampered ciphertext is rejected",
        runCatching { ObscuraCrypto.decryptContent(contentKey.encKey, contentVaultId, tampered) }.isFailure,
    )
    checkTrue(
        "truncated ciphertext is rejected",
        runCatching {
            ObscuraCrypto.decryptContent(contentKey.encKey, contentVaultId, sampleCt.copyOf(sampleCt.size - 20))
        }.isFailure,
    )

    // ── Filenames ────────────────────────────────────────────────────────────
    println("\nfilename.json")
    val filename = load(vectorDir, "filename.json")
    val nameKey = ObscuraCrypto.MasterKey(ObscuraCrypto.fromHex(filename.getString("masterKeyHex")))
    val nameCases = filename.getJSONArray("cases")
    for (i in 0 until nameCases.length()) {
        val case = nameCases.getJSONObject(i)
        val dirId = case.getString("dirId")
        val name = case.getString("name")
        val isDir = case.getString("kind") == "directory"
        val stored = ObscuraCrypto.encryptName(nameKey, dirId, name, isDir)
        check("encrypt name: \"$name\" in \"$dirId\" (${case.getString("kind")})", case.getString("storedName"), stored)
        check("decrypt name: \"$name\"", name, ObscuraCrypto.decryptName(nameKey, dirId, case.getString("storedName")))
    }

    // ── Free names ───────────────────────────────────────────────────────────
    //
    // The name a file gets when the one it wants is taken. The phone and the browser meet in the same folder, so
    // they have to agree on it.
    println("\nfreename.json")
    val freename = load(vectorDir, "freename.json").getJSONArray("cases")
    for (i in 0 until freename.length()) {
        val case = freename.getJSONObject(i)
        val wanted = case.getString("wanted")
        val taken = case.getJSONArray("taken").let { list -> List(list.length()) { list.getString(it) }.toMutableSet() }
        check("free name: \"${wanted.take(24)}\" with ${taken.size} taken", case.getString("free"), ObscuraCrypto.freeName(wanted) { it in taken })

        // The property behind the cases: never a taken name, never one the vault would refuse.
        taken += wanted
        checkTrue(
            "twelve clashes in a row stay usable: \"${wanted.take(24)}\"",
            (1..12).all {
                val free = ObscuraCrypto.freeName(wanted) { name -> name in taken }
                taken.add(free) && ObscuraCrypto.utf8(free).size <= ObscuraCrypto.maxNameBytes(false) && '\uFFFD' !in free
            },
        )
    }

    // ── Directory hashing ────────────────────────────────────────────────────
    println("\ndirhash.json")
    val dirhash = load(vectorDir, "dirhash.json")
    val macKey = ObscuraCrypto.fromHex(dirhash.getString("macKeyHex"))
    val dirCases = dirhash.getJSONArray("cases")
    for (i in 0 until dirCases.length()) {
        val case = dirCases.getJSONObject(i)
        check(
            "dir path: \"${case.getString("dirId")}\"",
            case.getString("path"),
            ObscuraCrypto.directoryPath(macKey, case.getString("dirId")),
        )
    }

    // ── Recovery phrase ──────────────────────────────────────────────────────
    //
    // The one cross-implementation contract a *user* touches directly: a phrase written down on the
    // phone has to open the vault in the browser. The rejections matter as much as the encodings —
    // an implementation that shrugged at a bad checksum would let someone file away a phrase that
    // does not work and find out years later.
    println("\nmnemonic.json")
    val mnemonic = load(vectorDir, "mnemonic.json")
    check(
        "wordlist digest",
        mnemonic.getString("wordlistSha256"),
        RecoveryWordlist.SOURCE_SHA256,
    )
    checkTrue("wordlist has 2048 words", RecoveryPhrase.words.size == 2048)
    checkTrue("word count", RecoveryPhrase.WORD_COUNT == mnemonic.getInt("wordCount"))
    checkTrue("entropy size", RecoveryPhrase.ENTROPY_BYTES == mnemonic.getInt("entropyBytes"))

    val phraseCases = mnemonic.getJSONArray("cases")
    for (i in 0 until phraseCases.length()) {
        val case = phraseCases.getJSONObject(i)
        val secret = ObscuraCrypto.fromHex(case.getString("secretHex"))
        val label = case.getString("secretHex").take(12)
        check("phrase encode: $label…", case.getString("phrase"), RecoveryPhrase.encode(secret))
        check(
            "phrase decode: $label…",
            case.getString("secretHex"),
            ObscuraCrypto.toHex(RecoveryPhrase.decode(case.getString("phrase"))),
        )
        check("phrase fingerprint: $label…", case.getString("fingerprint"), RecoveryPhrase.fingerprint(secret))
        // The end of the chain that matters: phrase to secret to the KEK that actually unwraps.
        check(
            "phrase recovery KEK: $label…",
            case.getString("recoveryKekHex"),
            ObscuraCrypto.toHex(
                ObscuraCrypto.deriveKekFromRecovery(
                    RecoveryPhrase.decode(case.getString("phrase")),
                    ObscuraCrypto.fromHex(mnemonic.optString("saltHex", "aa".repeat(32))),
                ),
            ),
        )
    }

    val tolerated = mnemonic.getJSONArray("tolerated")
    for (i in 0 until tolerated.length()) {
        val case = tolerated.getJSONObject(i)
        check(
            "phrase tolerates ${case.getString("name")}",
            case.getString("secretHex"),
            runCatching { ObscuraCrypto.toHex(RecoveryPhrase.decode(case.getString("input"))) }
                .getOrElse { "threw: ${it.message}" },
        )
    }

    val rejected = mnemonic.getJSONArray("rejected")
    for (i in 0 until rejected.length()) {
        val case = rejected.getJSONObject(i)
        val reason = runCatching { RecoveryPhrase.decode(case.getString("input")) }
            .fold({ "accepted" }, { (it as? RecoveryPhrase.PhraseException)?.reason?.name?.lowercase() ?: "wrong type" })
        check("phrase rejects ${case.getString("name")}", case.getString("reason"), reason)
    }

    println("\n${"=".repeat(60)}")
    println("passed: $passed   failed: $failed")
    if (failed == 0) println("Kotlin and TypeScript implementations agree on all vectors.")
    return failed
}

/**
 * Open a vault another implementation wrote, on a real disk, and write into it.
 *
 * The vector fixtures are all produced by the TypeScript reference, so they can only ever prove this
 * implementation *reads* what the reference writes. This is the other direction, and it is run
 * against a folder the C# desktop implementation created — three implementations, one vault, no
 * fixture in between.
 */
private fun runInterop(dir: File): Int {
    println("\nlive interop — ${dir.absolutePath}")
    val backend = FileSystemBackend(dir)
    val vault = ObscuraVault.unlockWithPassword(backend, "correct horse battery staple")
    if (vault == null) {
        println("  FAIL  could not unlock the interop vault")
        return 1
    }
    println("  PASS  unlocked ${vault.vaultId}")
    println("  ..    Photos/2026: ${vault.list("Photos/2026").joinToString(", ") { it.name }}")
    println("  ..    notes.txt: ${String(vault.readFile("notes.txt"), Charsets.UTF_8)}")
    println("  ..    from TypeScript: ${String(vault.readFile("Photos/2026/from-typescript.txt"), Charsets.UTF_8)}")
    vault.writeFile("Photos/2026/from-kotlin.txt", "round trip".toByteArray(Charsets.UTF_8))
    println("  PASS  wrote Photos/2026/from-kotlin.txt")

    // The sealed key backup written by the C# implementation. If this opens, the seal is one
    // cross-implementation format rather than three that happen to share a filename — and a user
    // who seals a backup on their desktop can actually restore it from their phone.
    val sealedFile = File(dir, "sealed-key-backup.json")
    if (sealedFile.exists()) {
        val recovered = VaultExporter.openKeyBackup(sealedFile.readText(Charsets.UTF_8), passphrase = "seal me")
        val manifest = VaultManifest.parse(recovered)
        if (manifest.vaultId == vault.vaultId) {
            println("  PASS  opened the C#-sealed key backup (${manifest.vaultId})")
        } else {
            println("  FAIL  sealed backup opened but names a different vault: ${manifest.vaultId}")
            return 1
        }

        // And re-seal it here, so the C# side proves it can read a Kotlin-written seal too.
        File(dir, "sealed-by-kotlin.json").writeText(
            VaultExporter.sealedKeyBackup(
                vault,
                passphrase = "seal me",
                profile = ObscuraVault.Argon2Profile(1024, 1, 1),
            ),
            Charsets.UTF_8,
        )
        println("  PASS  re-sealed as sealed-by-kotlin.json")
    }
    return 0
}

fun main(args: Array<String>) {
    if (args.size >= 2 && args[0] == "--interop") {
        kotlin.system.exitProcess(runInterop(File(args[1])))
    }
    val dir = File(if (args.isNotEmpty()) args[0] else "../../packages/crypto-core/vectors")
    // Primitives first, then the whole-vault fixture. Both must pass: matching primitives with a
    // mismatched vault layout still means an Android vault the web cannot open.
    val failures = runVectors(dir) +
        runVaultFixture(dir) +
        runFileSystemBackendChecks() +
        runVaultExporterChecks()
    if (failures > 0) {
        println("\nVECTOR MISMATCH — the Kotlin and TypeScript implementations disagree.")
        println("A vault written on Android would not open on the web. Do not ship.")
        kotlin.system.exitProcess(1)
    }
}
