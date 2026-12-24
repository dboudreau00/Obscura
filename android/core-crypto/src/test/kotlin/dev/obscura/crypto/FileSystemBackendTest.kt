package dev.obscura.crypto

import java.io.File
import java.nio.file.Files

/**
 * The on-device backend, and a full vault round trip on top of it.
 *
 * This is the storage the app actually uses out of the box, so "create a vault, write files, close
 * it, reopen it from disk, read them back" is the check that matters — not the individual methods.
 */

private var fsPassed = 0
private var fsFailed = 0

private fun ok(name: String, condition: Boolean, detail: String = "") {
    if (condition) {
        fsPassed++
        println("  PASS  $name")
    } else {
        fsFailed++
        println("  FAIL  $name${if (detail.isEmpty()) "" else " — $detail"}")
    }
}

private fun eq(name: String, expected: Any?, actual: Any?) =
    ok(name, expected == actual, "expected $expected, got $actual")

private fun throwsAny(name: String, body: () -> Unit) {
    try {
        body()
        ok(name, false, "no exception thrown")
    } catch (_: Exception) {
        ok(name, true)
    }
}

fun runFileSystemBackendChecks(): Int {
    fsPassed = 0
    fsFailed = 0
    println("\nFileSystemBackend")

    val root = Files.createTempDirectory("obscura-fs-test").toFile()
    try {
        val backend = FileSystemBackend(root)

        // ── basics ──────────────────────────────────────────────────────────
        backend.put("d/AB/CDEF/file.obs", "encrypted-bytes".toByteArray())
        ok("round trip", backend.get("d/AB/CDEF/file.obs").contentEquals("encrypted-bytes".toByteArray()))
        eq("stat", 15L, backend.stat("d/AB/CDEF/file.obs"))
        eq("stat of a missing object", null, backend.stat("d/AB/CDEF/nope.obs"))

        // The vault reads a 92-byte header before downloading anything; a wrong range here breaks
        // every size lookup and every video seek.
        ok("ranged read", backend.get("d/AB/CDEF/file.obs", 0L..8L).contentEquals("encrypted".toByteArray()))
        ok("range clamped past the end", backend.get("d/AB/CDEF/file.obs", 10L..999L).contentEquals("bytes".toByteArray()))

        backend.put("d/AB/CDEF/second.obs", "two".toByteArray())
        eq(
            "list is scoped to one directory",
            listOf("d/AB/CDEF/file.obs", "d/AB/CDEF/second.obs"),
            backend.list("d/AB/CDEF/"),
        )
        eq("list of a missing directory is empty", emptyList<String>(), backend.list("d/ZZ/NOPE/"))

        backend.move("d/AB/CDEF/second.obs", "d/AB/OTHER/moved.obs")
        ok("move relocates", backend.get("d/AB/OTHER/moved.obs").contentEquals("two".toByteArray()))
        eq("move leaves nothing behind", null, backend.stat("d/AB/CDEF/second.obs"))

        backend.delete("d/AB/OTHER/moved.obs")
        eq("delete", null, backend.stat("d/AB/OTHER/moved.obs"))
        backend.delete("d/AB/OTHER/already-gone.obs") // must not throw
        ok("deleting a missing object is a no-op", true)

        throwsAny("missing object throws") { backend.get("d/AB/CDEF/never-existed.obs") }

        // ── path traversal ──────────────────────────────────────────────────
        // Object paths come from HMACs so should never contain "..", but the guard is what stops a
        // format bug from becoming arbitrary file writes on someone's phone.
        for (attempt in listOf("../escaped.obs", "d/../../escaped.obs", "../../etc/passwd")) {
            throwsAny("refuses traversal: $attempt") { backend.put(attempt, "nope".toByteArray()) }
        }
        ok(
            "nothing escaped the root",
            File(root.parentFile, "escaped.obs").exists().not(),
        )

        // ── partial writes ──────────────────────────────────────────────────
        // put() writes to a temp file and renames, so a listing never shows a half-written object.
        backend.put("d/AB/CDEF/big.obs", ByteArray(200_000) { (it % 251).toByte() })
        ok("no .tmp files are listed", backend.list("d/AB/CDEF/").none { it.endsWith(".tmp") })
        eq("large object round trip", 200_000L, backend.stat("d/AB/CDEF/big.obs"))

        // ── a real vault on disk ────────────────────────────────────────────
        val vaultRoot = File(root, "vault")
        val created = ObscuraVault.create(
            FileSystemBackend(vaultRoot, create = true),
            "correct horse battery staple",
            ObscuraVault.Argon2Profile(1024, 1, 1),
        )
        created.vault.writeFile("Camera Roll/2026/08/IMG_0001.JPG", "a photo".toByteArray())
        created.vault.mkdirp("Documents")
        created.vault.lock()

        // Reopen from disk with a fresh backend — the case that actually matters, because it is
        // what happens after the process is killed.
        val reopened = ObscuraVault.unlockWithPassword(
            FileSystemBackend(vaultRoot),
            "correct horse battery staple",
        )
        if (reopened == null) {
            fsFailed++
            println("  FAIL  could not reopen the on-disk vault")
        } else {
            eq(
                "reopened file contents",
                "a photo",
                String(reopened.readFile("Camera Roll/2026/08/IMG_0001.JPG"), Charsets.UTF_8),
            )
            eq(
                "reopened listing",
                listOf("Camera Roll", "Documents"),
                reopened.list("").map { it.name },
            )
            eq("size without reading the body", 7L, reopened.sizeOf("Camera Roll/2026/08/IMG_0001.JPG"))
            ok("wrong password is refused", ObscuraVault.unlockWithPassword(FileSystemBackend(vaultRoot), "wrong") == null)
        }

        // ── trash-style move within a vault ─────────────────────────────────
        if (reopened != null) {
            reopened.writeFile("scratch.txt", "delete me".toByteArray())
            reopened.moveFile("scratch.txt", ".obscura/trash/trs_1")
            ok("moved out of its folder", !reopened.exists("scratch.txt"))
            eq(
                "still readable from the trash",
                "delete me",
                String(reopened.readFile(".obscura/trash/trs_1"), Charsets.UTF_8),
            )
        }
    } finally {
        root.deleteRecursively()
    }

    println("\n${"=".repeat(60)}")
    println("filesystem checks — passed: $fsPassed   failed: $fsFailed")
    return fsFailed
}
