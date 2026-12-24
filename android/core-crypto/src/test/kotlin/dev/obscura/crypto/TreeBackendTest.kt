package dev.obscura.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.junit.runners.Parameterized
import java.io.ByteArrayOutputStream
import java.io.IOException

@RunWith(Parameterized::class)
class TreeBackendTest(private val kind: Kind) {
    enum class Kind { IDS_ARE_PATHS, IDS_ARE_NUMBERS, ANDROID_9 }

    companion object {
        @JvmStatic
        @Parameterized.Parameters(name = "{0}")
        fun kinds() = Kind.entries
    }

    private val tree = FakeTree(numbers = kind == Kind.IDS_ARE_NUMBERS, lies = kind == Kind.ANDROID_9)
    private val backend = TreeBackend(tree, "Vault")

    /** The app after a restart, or another device with the same folder. */
    private fun other(of: FakeTree = tree) = TreeBackend(of, "Vault")

    private fun FakeTree.strangers() = names().filter { it.endsWith(".tmp") || " (" in it }

    @Test
    fun `a vault lives its life in a picked folder`() {
        val vault = newVault(backend)
        vault.write("notes.txt", "hello")
        vault.writeFile("Videos/clip.mp4", 3_000_000, PatternInput(3_000_000))
        vault.write("Photos/2026/a.jpg", "a")
        vault.moveFile("notes.txt", "letters.txt")
        vault.renameFolder("Photos", "Pictures")
        val trashed = Trash.move(vault, "Pictures/2026/a.jpg")
        Keyring.changePassword(vault, PASSWORD, "another one", FAST)

        val opened = reopen(other(), "another one")
        assertEquals("Pictures | Videos | letters.txt", opened.list().filter { it.name != ".obscura" }.joinToString(" | ") { it.name })
        assertEquals("hello", opened.text("letters.txt"))
        PatternOutput().let { opened.readTo("Videos/clip.mp4", it); it.assertIs("the clip", 3_000_000) }
        assertArrayEquals(ByteArray(5) { patternAt(1_500_000L + it) }, opened.readRange("Videos/clip.mp4", 1_500_000, 5))
        assertEquals(3_000_000L, opened.sizeOf("Videos/clip.mp4"))
        assertEquals("Pictures/2026/a.jpg", Trash.restore(opened, trashed.id))
        assertEquals("a", opened.text("Pictures/2026/a.jpg"))
        opened.deletePermanently("letters.txt")
        assertFalse(reopen(other(), "another one").exists("letters.txt"))
        assertEquals(emptyList<String>(), tree.strangers())
    }

    @Test
    fun `it is the same folder that every other client reads and writes`() {
        // Object by object into another kind of storage and back.
        newVault(backend).write("Photos/a.jpg", "from the phone")
        val copy = MemoryBackend()
        backend.list("").forEach { copy.put(it, backend.get(it)) }
        val there = reopen(copy)
        assertEquals("from the phone", there.text("Photos/a.jpg"))
        there.write("Photos/b.jpg", "from the computer")
        copy.list("").forEach { if (backend.stat(it) == null) tree.drop(it, copy.get(it)) }
        val back = reopen(other())
        assertEquals("a.jpg | b.jpg", back.names("Photos"))
        assertEquals("from the computer", back.text("Photos/b.jpg"))
    }

    @Test
    fun `a name another device took in the meantime is noticed`() {
        val here = newVault(backend)
        here.write("Shared/first.txt", "1")
        val there = reopen(other())
        there.write("Shared/same.txt", "theirs")

        // This one has a listing from before.
        failsWith<AlreadyExistsException>("the same name") { here.write("Shared/same.txt", "ours") }
        assertEquals("theirs", here.text("Shared/same.txt"))
        assertEquals("Shared/same (2).txt", here.write("Shared/same.txt", "ours", IfExists.RENAME))
        there.write("Shared/new.txt", "theirs")
        here.write("Shared/new.txt", "ours", IfExists.REPLACE)
        val seen = reopen(other())
        assertEquals("first.txt | new.txt | same (2).txt | same.txt", seen.names("Shared"))
        assertEquals("ours theirs ours", "${seen.text("Shared/new.txt")} ${seen.text("Shared/same.txt")} ${seen.text("Shared/same (2).txt")}")
        assertEquals("no object under a name that only the provider knows", emptyList<String>(), tree.strangers())
    }

    @Test
    fun `two devices that make the same folder share it`() {
        val here = newVault(backend)
        val there = reopen(other())
        here.write("before.txt", "x")
        there.write("Trip/theirs.jpg", "theirs")
        here.write("Trip/ours.jpg", "ours")
        assertEquals("ours.jpg | theirs.jpg", reopen(other()).names("Trip"))
        assertEquals(emptyList<String>(), tree.strangers())
    }

    @Test
    fun `what another device changes is seen when it is looked for`() {
        val here = newVault(backend)
        here.write("Shared/a.txt", "old")
        val there = reopen(other())
        there.write("Shared/b.txt", "b")
        assertEquals("a listing is always new", "a.txt | b.txt", here.names("Shared"))
        there.write("Shared/c.txt", "c")
        assertEquals("a file that is not in the listing is asked for", "c", here.text("Shared/c.txt"))
        // Replaced by a longer one: the kept size and the kept number are both wrong.
        there.write("Shared/a.txt", "a new and longer text", IfExists.REPLACE)
        assertEquals("a new and longer text", here.text("Shared/a.txt"))
        there.deletePermanently("Shared/b.txt")
        failsWith<NotFoundException>("reading a deleted file", "b.txt") { here.readFile("Shared/b.txt") }
        assertEquals("a.txt | c.txt", here.names("Shared"))
    }

    // ── the power goes at any moment ─────────────────────────────────────────

    /**
     * Do [act] on a copy of the folder and pull the plug at each call in turn, and in the middle of each write. [check]
     * looks at what a new start finds.
     */
    private fun interruptedAnywhere(act: (ObscuraVault) -> Unit, copiedUpTo: Long = Long.MAX_VALUE, password: String = PASSWORD, check: (FakeTree, Boolean) -> Unit) {
        var points = 0
        for (bytes in listOf(-1, 0, 7)) {
            var stopAt = 0
            while (true) {
                val moment = tree.copy()
                val vault = reopen(TreeBackend(moment, "Vault", copiedUpTo), password)
                var count = 0
                var writes = 0
                moment.before = { call, _ ->
                    if (bytes < 0) {
                        if (count++ == stopAt) moment.kill()
                    } else if (call == "write" && writes++ == stopAt) {
                        moment.cutAfter = bytes
                    }
                }
                val done = try {
                    act(vault)
                    true
                } catch (_: Killed) {
                    false
                }
                moment.revive()
                check(moment, done)
                points++
                stopAt++
                if (done) break
            }
        }
        assertTrue("only $points moments were tried", points > 8)
    }

    @Test
    fun `changing the password never leaves the vault without a manifest`() {
        newVault(backend).write("a.txt", "a")
        interruptedAnywhere({ Keyring.changePassword(it, PASSWORD, "the new password", FAST) }) { moment, done ->
            val found = ObscuraVault.inspect(other(moment))
            assertEquals("${moment.names()}", VaultState.READY, found.state)
            val old = ObscuraVault.unlockWithPassword(other(moment), PASSWORD)
            val new = ObscuraVault.unlockWithPassword(other(moment), "the new password")
            assertTrue("one of the two passwords, and only one", (old == null) != (new == null))
            if (done) assertNotNull("it was reported as changed", new)
            assertEquals("a", (old ?: new)!!.text("a.txt"))
            assertEquals("the copy beside it goes once the manifest is good", emptyList<String>(), moment.names().filter { "json.tmp-" in it })
        }
    }

    @Test
    fun `a damaged manifest without a copy stays damaged and is never missing`() {
        newVault(backend).write("a.txt", "a")
        tree.children(tree.root()!!.id).single { it.name == VaultManifest.MANIFEST_PATH }.let { tree.write(it.id) { out -> out.write("{ half".toByteArray()) } }
        assertEquals(VaultState.DAMAGED, ObscuraVault.inspect(other()).state)
        failsWith<VaultExistsException>("make another one over it") { ObscuraVault.create(other(), "x", FAST) }
    }

    @Test
    fun `a manifest from a newer version is not repaired`() {
        val vault = newVault(backend)
        val older = vault.manifest.rawJson.toByteArray()
        val newer = vault.manifest.rawJson.replace("\"version\": 1", "\"version\": 2").toByteArray()
        backend.put(VaultManifest.MANIFEST_PATH, newer)
        tree.drop("${VaultManifest.MANIFEST_PATH}.tmp-0123456789abcdef.tmp", older)
        assertEquals(VaultState.NEWER, ObscuraVault.inspect(other()).state)
        assertArrayEquals(newer, other().get(VaultManifest.MANIFEST_PATH))
    }

    @Test
    fun `an interrupted write leaves the vault as it was`() {
        newVault(backend).write("Folder/a.txt", "a")
        interruptedAnywhere({ it.write("Folder/b.txt", "the second file") }) { moment, done ->
            val vault = reopen(other(moment))
            val listing = vault.listDetailed("Folder")
            assertEquals("nothing that cannot be read", emptyList<String>(), listing.unreadable)
            val names = listing.entries.map { it.name }
            assertTrue("$names", names == listOf("a.txt", "b.txt") || (names == listOf("a.txt") && !done))
            if ("b.txt" in names) assertEquals("the second file", vault.text("Folder/b.txt"))
            // Whatever was left behind goes at the next start, and it does not get in the way before.
            other(moment).removeUnfinished(Long.MAX_VALUE)
            assertEquals(emptyList<String>(), moment.strangers())
        }
    }

    @Test
    fun `an interrupted move leaves the file in one place or the other`() {
        val vault = newVault(backend)
        vault.write("Folder/a.txt", "precious")
        vault.mkdirp("Other")
        interruptedAnywhere({ it.moveFile("Folder/a.txt", "Other/b.txt") }) { moment, done ->
            val opened = reopen(other(moment))
            val places = listOf("Folder/a.txt", "Other/b.txt").filter { opened.exists(it) }
            assertTrue("it is gone", places.isNotEmpty())
            places.forEach { assertEquals("precious", opened.text(it)) }
            if (done) assertEquals(listOf("Other/b.txt"), places)
        }
    }

    @Test
    fun `a large file is moved without a copy, and put back when its new name is taken`() {
        val large = TreeBackend(tree, "Vault", copiedUpTo = 10)
        val vault = newVault(large)
        vault.write("Folder/a.txt", "precious and long")
        vault.write("Other/z.txt", "z")
        val before = tree.calls.toMap()
        vault.moveFile("Folder/a.txt", "Other/b.txt")
        assertEquals("nothing was read or written", before["write"], tree.calls["write"])
        assertEquals("precious and long", reopen(other()).text("Other/b.txt"))
        vault.moveFile("Other/b.txt", "Other/c.txt")
        assertEquals("c.txt | z.txt", vault.names("Other"))

        // Another device takes the name while this one still believes that it is free.
        reopen(other()).write("Other/taken.txt", "theirs")
        failsWith<AlreadyExistsException>("a taken name") { vault.moveFile("Other/c.txt", "Other/taken.txt") }
        reopen(other()).write("Folder/taken.txt", "theirs")
        failsWith<AlreadyExistsException>("a taken name in another folder") { vault.moveFile("Other/c.txt", "Folder/taken.txt") }
        val opened = reopen(other())
        assertEquals("precious and long", opened.text("Other/c.txt"))
        assertEquals("theirs theirs", "${opened.text("Other/taken.txt")} ${opened.text("Folder/taken.txt")}")
        assertEquals(emptyList<String>(), tree.strangers())
    }

    // ── trouble ──────────────────────────────────────────────────────────────

    @Test
    fun `a folder that is gone is reported and not made again`() {
        val vault = newVault(backend)
        vault.write("a.txt", "a")
        for (state in listOf<(Boolean) -> Unit>({ tree.isGone = it }, { tree.isForbidden = it })) {
            state(true)
            for ((what, act) in listOf<Pair<String, () -> Unit>>(
                "list" to { vault.list() }, "read" to { vault.readFile("a.txt") }, "write" to { vault.write("b.txt", "b") },
                "trash" to { Trash.move(vault, "a.txt") }, "exists" to { vault.exists("a.txt") }, "delete" to { vault.deletePermanently("a.txt") },
                "look" to { ObscuraVault.inspect(other()) }, "export" to { VaultExporter.export(vault, ByteArrayOutputStream()) },
                "create" to { ObscuraVault.create(other(), "x", FAST) }, "clean up" to { other().removeUnfinished(0) },
            )) failsWith<StorageGoneException>(what, "Vault") { act() }
            state(false)
        }
        assertEquals("a", reopen(other()).text("a.txt"))
        assertEquals("a.txt", vault.names())
    }

    @Test
    fun `nothing is written once another program has taken the manifest away`() {
        val vault = newVault(backend)
        vault.write("a.txt", "a")
        tree.children(tree.root()!!.id).single { it.name == VaultManifest.MANIFEST_PATH }.let { tree.delete(it.id) }
        val before = tree.names().size
        failsWith<ManifestMissingException>("write") { vault.write("b.txt", "b") }
        assertEquals(before, tree.names().size)
    }

    @Test
    fun `a source that ends early stores nothing`() {
        val vault = newVault(backend)
        failsWith<SourceChangedException>("too short") { vault.writeFile("a.bin", 100, PatternInput(50)) }
        failsWith<SourceChangedException>("too short for the storage") { backend.put("d/AA/a.obs", PatternInput(50), 100) }
        assertEquals(null, backend.stat("d/AA/a.obs"))
        assertEquals("", vault.names())
        assertEquals(emptyList<String>(), tree.strangers())
    }

    @Test
    fun `one conflict file of a sync tool does not close the folder`() {
        val vault = newVault(backend)
        vault.write("Folder/a.txt", "a")
        val stored = objectOf(backend, vault, "Folder", "a.txt")
        tree.drop(stored.removeSuffix(".obs") + ".sync-conflict-20261223-120000-ABCDEFG.obs", backend.get(stored))
        val listing = vault.listDetailed("Folder")
        assertEquals(listOf("a.txt"), listing.entries.map { it.name })
        assertEquals(1, listing.unreadable.size)
    }

    @Test
    fun `the longest names fit`() {
        val vault = newVault(backend)
        val name = "x".repeat(ObscuraCrypto.maxNameBytes(isDirectory = false))
        vault.write(name, "long")
        vault.mkdirp("y".repeat(ObscuraCrypto.maxNameBytes(isDirectory = true)))
        assertTrue(tree.names().all { it.length <= 255 })
        assertEquals("long", reopen(other()).text(name))

        // Also while one is being written. If the provider cut it, the ending would go that tells everyone to look away.
        tree.before = { call, _ -> if (call == "write") tree.kill() }
        failsWith<Killed>("the write") { vault.write("z".repeat(name.length), "x") }
        tree.revive()
        assertEquals(1, tree.names().count { it.endsWith(".tmp") })
        assertEquals(emptyList<String>(), reopen(other()).listDetailed().unreadable)
    }

    @Test
    fun `cleaning up takes only our own leftovers, and none that is still in use`() {
        val vault = newVault(backend)
        vault.write("Folder/a.txt", "a")
        val folder = objectOf(backend, vault, "Folder", "a.txt").substringBeforeLast('/')
        tree.drop("$folder/abc.obs.tmp-0123456789abcdef.tmp", ByteArray(3))
        tree.drop("$folder/.tmp-0123456789abcdef.tmp", ByteArray(3))
        tree.drop("$folder/~syncthing~abc.obs.tmp", ByteArray(3))
        tree.drop("My own file.tmp", ByteArray(3))
        other().removeUnfinished(before = 0)
        assertEquals("too new to touch", 4, tree.names().count { it.endsWith(".tmp") })
        other().removeUnfinished(before = 1)
        assertEquals(listOf(".tmp-0123456789abcdef.tmp", "My own file.tmp", "~syncthing~abc.obs.tmp"), tree.names().filter { it.endsWith(".tmp") }.sorted())
    }

    @Test
    fun `a place that cannot rename is refused before a vault is put there`() {
        backend.tryOut()
        assertEquals("nothing is left behind", emptyList<String>(), tree.names())
        tree.before = { call, _ -> if (call == "rename") throw IOException("Not here") }
        failsWith<StorageException>("no renaming", "Choose another folder") { other().tryOut() }
        tree.before = { _, _ -> }
        tree.isGone = true
        failsWith<StorageGoneException>("no folder", "Vault") { other().tryOut() }
    }

    @Test
    fun `a thousand files do not mean a thousand listings`() {
        // It has to look after each file. That is the price for not believing it.
        assumeTrue(kind != Kind.ANDROID_9)
        val vault = newVault(backend)
        vault.write("Camera Roll/2026/12/first.jpg", "x")
        tree.calls.clear()
        repeat(300) { vault.write("Camera Roll/2026/12/IMG_$it.jpg", "photo $it") }
        assertTrue("${tree.calls}", (tree.calls["children"] ?: 0) <= 2)
        assertTrue("about five calls for each: ${tree.calls}", tree.calls.values.sum() <= 300 * 5)

        val opened = reopen(other())
        opened.list("Camera Roll/2026/12")
        tree.calls.clear()
        repeat(300) { assertEquals("photo $it", opened.text("Camera Roll/2026/12/IMG_$it.jpg")) }
        assertEquals("one call for each photo", mapOf("read" to 300), tree.calls)
    }
}
