package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VaultCopyTest {
    private val phone = MemoryBackend()
    private val vault = newVault(phone).also {
        it.write("a.txt", "a")
        it.write("Photos/2026/b.jpg", "b")
        it.writeFile("large.mp4", 2_500_000, PatternInput(2_500_000))
        Trash.move(it, "Photos/2026/b.jpg")
    }
    private val tree = FakeTree()
    private fun folder(of: FakeTree = tree) = TreeBackend(of, "Vault")

    @Test
    fun `the copy is the same vault, object for object`() {
        val steps = mutableListOf<Pair<Long, Long>>()
        tree.drop("Something else.txt", "not ours".toByteArray())
        assertTrue(VaultCopy.run(phone, folder()) { done, total -> steps += done to total })
        val copy = folder()
        assertEquals(snapshot(phone), phone.list("").joinToString("\n") { path -> snapshot(copy).lines().single { it.startsWith("$path ") } })
        assertEquals(steps.last().first, steps.last().second)

        val moved = vault.at(copy)
        vault.lock()
        assertEquals("the copy has a key of its own", "a", moved.text("a.txt"))
        PatternOutput().let { moved.readTo("large.mp4", it); it.assertIs("the video", 2_500_000) }
        assertEquals(1, Trash.list(moved).size)
        assertEquals("a second time there is nothing to do", true, VaultCopy.run(phone, folder()))
    }

    @Test
    fun `cut off anywhere, it is no vault yet, and goes on`() {
        var stopAt = 0
        while (true) {
            val moment = tree.copy()
            var count = 0
            moment.before = { _, _ -> if (count++ == stopAt) moment.kill() }
            val done = try {
                VaultCopy.run(phone, folder(moment))
            } catch (_: Killed) {
                false
            }
            moment.revive()
            if (done) break
            val manifest = moment.names().contains(VaultManifest.MANIFEST_PATH)
            if (manifest) assertEquals("if it looks like a vault it is all of it", snapshot(phone), snapshot(folder(moment)))
            assertTrue(VaultCopy.run(phone, folder(moment)))
            assertEquals(snapshot(phone), snapshot(folder(moment)))
            stopAt += 7
        }
        assertTrue(stopAt > 50)
    }

    @Test
    fun `a file that changed since the last attempt is copied again`() {
        var asked = 0
        assertFalse(VaultCopy.run(phone, folder(), isStopped = { ++asked > 6 }))
        // The same name and the same size.
        vault.write("a.txt", "Z", IfExists.REPLACE)
        assertTrue(VaultCopy.run(phone, folder()))
        assertEquals("Z", reopen(folder()).text("a.txt"))
    }

    @Test
    fun `another vault in that folder is left alone`() {
        val theirs = newVault(folder())
        theirs.write("theirs.txt", "theirs")
        val before = snapshot(folder())
        failsWith<VaultExistsException>("over another vault", "a vault in that folder") { VaultCopy.run(phone, folder()) }
        folder().delete(VaultManifest.MANIFEST_PATH)
        failsWith<VaultExistsException>("into its files", "another vault") { VaultCopy.run(phone, folder()) }
        folder().put(VaultManifest.MANIFEST_PATH, theirs.manifest.rawJson.toByteArray())
        assertEquals(before, snapshot(folder()))
        failsWith<VaultExistsException>("open it with our key") { vault.at(folder()) }
    }

    @Test
    fun `what did not arrive is noticed before anyone switches`() {
        val lossy = object : StorageBackend by folder() {
            private var count = 0
            private val inner = folder()
            override fun put(path: String, source: java.io.InputStream, length: Long, replace: Boolean) {
                if (++count != 3) inner.put(path, source, length, replace)
            }
            override fun listObjects(prefix: String) = inner.listObjects(prefix)
            override fun list(prefix: String) = inner.list(prefix)
        }
        failsWith<StorageException>("one object is missing", "still in its old place") { VaultCopy.run(phone, lossy) }
        assertFalse(VaultManifest.MANIFEST_PATH in tree.names())
        assertTrue(VaultCopy.run(phone, folder()))

        val one = objectOf(phone, vault, "", "a.txt")
        folder().delete(one)
        failsWith<IntegrityException>("a copy that lost a file later") { vault.at(folder()) }
    }
}
