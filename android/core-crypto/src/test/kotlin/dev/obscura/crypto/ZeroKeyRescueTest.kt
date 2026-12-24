package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class ZeroKeyRescueTest {
    private val backend = HookedBackend(MemoryBackend())
    private val vault = newVault(backend)

    /** The vault as version 0.5 went on using it after a lock. */
    private val lost = ObscuraVault.attach(vault.manifest, ObscuraCrypto.MasterKey.ofZeros(), backend)

    private fun harm() {
        vault.write("Camera Roll/2026/08/before.jpg", "before the lock")
        val healthy = snapshot(backend)
        lost.write("Camera Roll/2026/08/a.jpg", "a")
        lost.write("Camera Roll/2026/08/b.jpg", "b")
        lost.write("Camera Roll/2026/07/c.jpg", "c")
        lost.writeFile("large.mp4", 3_000_000, PatternInput(3_000_000))
        assertTrue("all of it is there and none of it in the vault", snapshot(backend).lines().size > healthy.lines().size + 4)
        assertEquals("Camera Roll", vault.names())
    }

    /** Objects that only zeros open. */
    private fun leftBehind() = backend.list(lost.folderPrefix(ObscuraVault.ROOT_DIR_ID)).size

    @Test
    fun `what was stored under zeros comes back under the real key`() {
        harm()
        val counts = mutableListOf<Int>()
        val result = ZeroKeyRescue.run(vault, counts::add)
        assertEquals(ZeroKeyRescue.Result(4, emptyList()), result)
        assertEquals(listOf(1, 2, 3, 4), counts)

        val opened = reopen(backend)
        assertEquals("a b c", listOf("08/a", "08/b", "07/c").joinToString(" ") { opened.text("Recovered/Camera Roll/2026/$it.jpg") })
        PatternOutput().let { opened.readTo("Recovered/large.mp4", it); it.assertIs("the video", 3_000_000) }
        assertEquals("before the lock", opened.text("Camera Roll/2026/08/before.jpg"))
        assertEquals("nothing is left that anyone can read", 0, leftBehind())
        val expected = opened.listAll()
        assertEquals("and no object without a place", expected, backend.list("d/").count { it.endsWith(".obs") })
        assertEquals("a second look finds nothing", ZeroKeyRescue.Result(0, emptyList()), ZeroKeyRescue.run(opened))
    }

    @Test
    fun `it looks where version 0_5 stored them`() {
        // Made by that version. Under zeros every vault gets the same name for the same folder at the top.
        lost.mkdirp("Camera Roll")
        assertTrue(backend.stat("d/WD/MHGKHZAQQB7E75PEZWHQPQQ3RVYWGD/qHZww9zHUikzCmbiDyhANSEMVHaBrMHoVBBT.obsd") != null)
    }

    @Test
    fun `the old copy stays when the new one cannot be read back`() {
        harm()
        val memory = backend.inner
        val careless = object : StorageBackend by memory {
            override fun put(path: String, source: java.io.InputStream, length: Long, replace: Boolean) {
                memory.put(path, source, length, replace)
                if (path.endsWith(".obs")) memory.put(path, memory.get(path).also { it[it.size - 1] = (it.last().toInt() xor 1).toByte() })
            }
        }
        val before = leftBehind()
        val result = ZeroKeyRescue.run(reopen(careless))
        assertEquals("rescued and failed", 0 to 4, result.rescued to result.failures.size)
        assertEquals(before, leftBehind())
        assertEquals("a", lost.text("Camera Roll/2026/08/a.jpg"))
    }

    private fun ObscuraVault.listAll(folder: String = ""): Int = list(folder).sumOf {
        if (it.isDirectory) listAll(if (folder.isEmpty()) it.name else "$folder/${it.name}") else 1
    }

    @Test
    fun `a healthy vault costs one listing`() {
        vault.write("a.jpg", "a")
        val asked = mutableListOf<String>()
        backend.before = { operation, _ -> asked += operation }
        assertEquals(ZeroKeyRescue.Result(0, emptyList()), ZeroKeyRescue.run(vault))
        assertEquals(listOf("list"), asked)
    }

    @Test
    fun `interrupted anywhere, it goes on without loss and without doubles`() {
        harm()
        // Cut it off at each operation in turn, as a killed app does, until it gets through.
        var step = 0
        while (true) {
            var count = 0
            backend.before = { _, _ -> if (++count > step) throw InterruptedError() }
            step += 3
            try {
                ZeroKeyRescue.run(reopenQuietly())
                break
            } catch (_: InterruptedError) {
                // The next unlock.
            }
        }
        backend.before = null
        val opened = reopen(backend)
        assertEquals("a.jpg | b.jpg", opened.names("Recovered/Camera Roll/2026/08"))
        assertEquals("c.jpg", opened.names("Recovered/Camera Roll/2026/07"))
        assertEquals("Camera Roll | large.mp4", opened.names("Recovered"))
        assertEquals(0, leftBehind())
    }

    private class InterruptedError : Error()

    private fun reopenQuietly(): ObscuraVault {
        val hook = backend.before
        backend.before = null
        return reopen(backend).also { backend.before = hook }
    }

    @Test
    fun `what cannot be read stays where it is, and the rest is rescued`() {
        harm()
        val bad = objectOf(backend, lost, "Camera Roll/2026/08", "a.jpg")
        backend.put(bad, backend.get(bad).also { it[it.size - 1] = (it.last().toInt() xor 1).toByte() })
        repeat(2) { round ->
            val result = ZeroKeyRescue.run(vault)
            assertEquals(if (round == 0) 3 else 0, result.rescued)
            assertEquals(listOf("Camera Roll/2026/08/a.jpg"), result.failures.map { it.path })
        }
        assertTrue(backend.stat(bad) != null)
    }

    @Test
    fun `a full disk loses nothing`() {
        harm()
        backend.before = { operation, path -> if (operation == "put" && path.endsWith(".obs")) throw IOException("No space left on device") }
        val result = ZeroKeyRescue.run(vault)
        assertEquals("rescued and failed", 0 to 4, result.rescued to result.failures.size)
        backend.before = null
        assertEquals(4, ZeroKeyRescue.run(vault).rescued)
    }

    @Test
    fun `what someone else puts into a shared place is not taken in and not deleted`() = withFolder { disk ->
        FakeDrive().use { drive ->
            for (shared in listOf(TreeBackend(FakeTree(), "Vault"), drive.client(), FileSystemBackend(disk))) {
                val vault = newVault(shared)
                vault.write("mine.txt", "mine")
                // Everybody can do this who can write there. The manifest is no secret, and neither are zeros.
                val planted = ObscuraVault.attach(vault.manifest, ObscuraCrypto.MasterKey.ofZeros(), shared)
                planted.write("Camera Roll/planted.jpg", "planted")
                val before = snapshot(shared)

                assertEquals(shared.kind, ZeroKeyRescue.Result(0, emptyList()), ZeroKeyRescue.run(vault))
                assertEquals("${shared.kind}: nothing of it is in the vault", "mine.txt", vault.names())
                assertEquals("${shared.kind}: and it was not touched", before, snapshot(shared))
            }
        }
    }

    @Test
    fun `a lock ends it`() {
        harm()
        failsWith<VaultLockedException>("locked after the first file") { ZeroKeyRescue.run(vault) { vault.lock() } }
        assertEquals(3, ZeroKeyRescue.run(reopen(backend)).rescued)
        assertEquals(0, leftBehind())
    }
}
