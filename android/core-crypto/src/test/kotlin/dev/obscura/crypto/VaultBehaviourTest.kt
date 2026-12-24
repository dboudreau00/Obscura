package dev.obscura.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.IOException
import java.io.OutputStream
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.zip.ZipInputStream

/**
 * What the vectors cannot say: how the vault behaves when something goes wrong.
 *
 * Each test stands for a way in which files were lost, or could have been: a lock in the middle of a write, two
 * writers of one name, a sync tool's leftovers, a manifest that is gone. `desktop/Obscura.Vectors/CoreTests.cs`
 * holds the C# implementation to the same behaviour.
 */
class VaultBehaviourTest {

    // ── locking (spec section 2) ────────────────────────────────────────────

    @Test
    fun `a locked vault refuses everything and changes nothing`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        vault.write("kept.txt", "kept")
        val before = snapshot(memory)
        vault.lock()
        failsWith<VaultLockedException>("write") { vault.write("late.txt", "x") }
        failsWith<VaultLockedException>("mkdirp") { vault.mkdirp("Late") }
        failsWith<VaultLockedException>("list") { vault.list() }
        failsWith<VaultLockedException>("read") { vault.readFile("kept.txt") }
        failsWith<VaultLockedException>("range") { vault.readRange("kept.txt", 0, 1) }
        failsWith<VaultLockedException>("move") { vault.moveFile("kept.txt", "moved.txt") }
        failsWith<VaultLockedException>("trash") { Trash.move(vault, "kept.txt") }
        failsWith<VaultLockedException>("manifest") { vault.updateManifest { } }
        failsWith<VaultLockedException>("export") { VaultExporter.export(vault, ByteArrayOutputStream()) }
        assertEquals(before, snapshot(memory))
    }

    @Test
    fun `a lock during a write stores nothing`() = withFolder { folder ->
        for (backend in listOf(MemoryBackend(), FileSystemBackend(folder))) {
            val vault = newVault(backend)
            vault.write("kept.txt", "kept")
            val before = snapshot(backend)
            val size = 700_000L
            failsWith<VaultLockedException>("write") {
                vault.writeFile("late.bin", size, PatternInput(size) { at -> if (at > size / 2) vault.lock() })
            }
            assertEquals(before, snapshot(backend))
        }
        assertEquals(emptyList<String>(), folder.leftovers())
    }

    @Test
    fun `a lock while a folder is being made leaves no part of it under a zero key`() {
        for (suffix in listOf(".obsd", ".dir")) {
            val hooked = HookedBackend(MemoryBackend())
            val vault = newVault(hooked)
            hooked.before = { operation, path -> if (operation == "put" && path.endsWith(suffix)) vault.lock() }
            failsWith<VaultLockedException>("mkdirp ($suffix)") { vault.mkdirp("Holiday") }
            assertEquals(emptyList<String>(), hooked.inner.list("d/").filter { opensWithZeroKey(vault.vaultId, hooked.inner.get(it)) })
        }
    }

    private fun opensWithZeroKey(vaultId: String, stored: ByteArray): Boolean = try {
        ObscuraCrypto.decryptContent(ByteArray(ObscuraCrypto.SUBKEY_LEN), vaultId, stored)
        true
    } catch (_: ObscuraException) {
        false
    }

    @Test
    fun `whatever is stored in a race with a lock opens with the real key`() {
        for (round in 0 until 40) {
            val shared = MemoryBackend()
            val vault = newVault(shared)
            val stored = ConcurrentLinkedQueue<String>()
            together(9) { i ->
                if (i == 8) {
                    val until = System.nanoTime() + round * 100_000L
                    while (System.nanoTime() < until) Thread.onSpinWait()
                    vault.lock()
                    return@together
                }
                try {
                    for (n in 0 until 20) {
                        vault.write("$i-$n.txt", "secret")
                        stored += "$i-$n.txt"
                    }
                } catch (_: VaultLockedException) {
                }
            }
            assertEquals("round $round: objects under a zero key", 0, shared.list("d/").count { opensWithZeroKey(vault.vaultId, shared.get(it)) })
            val visible = reopen(shared).list().map { it.name }.toSet()
            assertEquals("round $round: reported stored and missing", emptyList<String>(), stored.filter { it !in visible })
        }
    }

    @Test
    fun `a lock during a listing or an export is an error, not an early end`() {
        val hooked = HookedBackend(MemoryBackend())
        val empty = newVault(hooked)
        hooked.before = { operation, _ -> if (operation == "list") empty.lock() }
        failsWith<VaultLockedException>("list") { empty.list() }

        val vault = newVault(MemoryBackend())
        repeat(5) { vault.write("F$it/file.txt", "x") }
        failsWith<VaultLockedException>("export") {
            VaultExporter.export(vault, ByteArrayOutputStream()) { _, done -> if (done == 2) vault.lock() }
        }
    }

    @Test
    fun `an open file stops being readable when the vault is locked`() {
        val vault = newVault(MemoryBackend())
        vault.writeFile("video.mp4", 600_000, PatternInput(600_000))
        val file = vault.openFile("video.mp4")
        assertEquals(600_000L, file.size)
        assertEquals(patternAt(300_000), file.read(300_000, 1)[0])
        vault.lock()
        failsWith<VaultLockedException>("read") { file.read(0, 1) }
    }

    // ── manifests (spec section 4.1) ────────────────────────────────────────

    @Test
    fun `creating never replaces a vault`() {
        val memory = MemoryBackend()
        newVault(memory).write("a.txt", "old vault")
        val before = snapshot(memory)
        failsWith<VaultExistsException>("create") { ObscuraVault.create(memory, "another", FAST) }
        assertEquals(before, snapshot(memory))
        assertEquals("old vault", reopen(memory).text("a.txt"))
    }

    @Test
    fun `a check that fails is not an answer of absent`() {
        val failing = HookedBackend(MemoryBackend())
        failing.before = { operation, path -> if (operation == "stat" && path == VaultManifest.MANIFEST_PATH) throw IOException("no answer") }
        failsWith<IOException>("create") { ObscuraVault.create(failing, PASSWORD, FAST) }
        assertEquals("", snapshot(failing.inner))
    }

    @Test
    fun `creating over files whose manifest is missing is refused`() {
        val orphaned = MemoryBackend()
        newVault(orphaned).write("a.txt", "x")
        orphaned.delete(VaultManifest.MANIFEST_PATH)
        failsWith<ManifestMissingException>("create") { ObscuraVault.create(orphaned, PASSWORD, FAST) }
        assertEquals(VaultState.MANIFEST_MISSING, ObscuraVault.inspect(orphaned).state)
    }

    @Test
    fun `creation that stops halfway leaves no vault behind`() {
        val full = HookedBackend(MemoryBackend())
        full.before = { operation, path -> if (operation == "put" && path.endsWith(".dir")) throw IOException("disk full") }
        failsWith<IOException>("create") { ObscuraVault.create(full, PASSWORD, FAST) }
        assertEquals("", snapshot(full.inner))
    }

    @Test
    fun `two creations at once give one vault`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        val late = HookedBackend(backend)
        late.before = { operation, _ -> if (operation == "put" && !File(folder, VaultManifest.MANIFEST_PATH).exists()) newVault(backend) }
        failsWith<VaultExistsException>("create") { ObscuraVault.create(late, "mine", FAST) }
        assertNotNull(ObscuraVault.unlockWithPassword(backend, PASSWORD))
    }

    @Test
    fun `a manifest that cannot be used says why`() {
        val memory = MemoryBackend()
        newVault(memory).write("a.txt", "x")
        val text = String(memory.get(VaultManifest.MANIFEST_PATH), Charsets.UTF_8)
        fun stateOf(manifest: String): VaultState = MemoryBackend().let {
            it.put(VaultManifest.MANIFEST_PATH, manifest.toByteArray())
            ObscuraVault.inspect(it).state
        }

        assertEquals(VaultState.NONE, ObscuraVault.inspect(MemoryBackend()).state)
        assertEquals(VaultState.READY, stateOf(text))
        assertEquals(VaultState.READY, stateOf("\uFEFF$text"))
        assertEquals(VaultState.READY, stateOf(text.replace("262144", "262144.0")))
        assertEquals(VaultState.NEWER, stateOf(text.replace("\"version\": 1", "\"version\": 2")))
        assertEquals(VaultState.NEWER, stateOf(text.replace("OBSCURA-1", "OBSCURA-2")))
        for ((name, damaged) in mapOf(
            "empty file" to "",
            "cut short" to text.take(text.length / 2),
            "null" to "null",
            "a list" to "[]",
            "version as text" to text.replace("\"version\": 1", "\"version\": \"1\""),
            "chunk size 0" to text.replace("262144", "0"),
            "no keys" to text.replace("\"keyWraps\"", "\"keys\""),
            "a cost of four gigabytes" to text.replace("\"m\": 64", "\"m\": 4194304"),
            "a cost as text" to text.replace("\"m\": 64", "\"m\": \"64\""),
        )) {
            assertEquals(name, VaultState.DAMAGED, stateOf(damaged))
        }
        failsWith<NewerVersionException>("unlock") {
            ObscuraVault.unlockWithPassword(MemoryBackend().also { it.put(VaultManifest.MANIFEST_PATH, text.replace("\"version\": 1", "\"version\": 2").toByteArray()) }, PASSWORD)
        }
    }

    @Test
    fun `damaged manifests raise only our own errors`() {
        val memory = MemoryBackend()
        newVault(memory)
        val text = String(memory.get(VaultManifest.MANIFEST_PATH), Charsets.UTF_8)
        val random = java.util.Random(1)
        repeat(1500) {
            val mutated = text.toCharArray()
            repeat(1 + random.nextInt(3)) { mutated[random.nextInt(mutated.size)] = (32 + random.nextInt(95)).toChar() }
            memory.put(VaultManifest.MANIFEST_PATH, String(mutated).toByteArray())
            try {
                val manifest = ObscuraVault.inspect(memory).manifest
                // The changed cost may be anything up to the limit; the smallest ones are enough here.
                if (manifest != null && manifest.keyWraps.all { it.argonMemoryKiB <= 999 && it.argonIterations <= 9 }) {
                    ObscuraVault.unlockWithPassword(memory, manifest, PASSWORD)
                }
            } catch (_: ObscuraException) {
            }
        }
    }

    @Test
    fun `a damaged key is not a wrong password`() {
        val memory = MemoryBackend()
        val created = ObscuraVault.create(memory, PASSWORD, FAST)
        assertNull(ObscuraVault.unlockWithPassword(memory, "wrong"))
        fun damage(from: String, to: String) =
            memory.put(VaultManifest.MANIFEST_PATH, created.vault.manifest.rawJson.replace(from, to).toByteArray())

        damage(created.vault.manifest.wrapOfType("password")!!.kdfSalt, "!!not base64!!")
        failsWith<DamagedManifestException>("unlock") { ObscuraVault.unlockWithPassword(memory, PASSWORD) }
        assertNotNull(ObscuraVault.unlockWithRecovery(memory, ObscuraVault.readManifest(memory), created.recoveryCode))

        damage("argon2id", "argon3")
        failsWith<NewerVersionException>("unlock") { ObscuraVault.unlockWithPassword(memory, PASSWORD) }
    }

    @Test
    fun `a cost this device cannot pay is not a wrong password`() {
        // The heap is at most a quarter of this machine's memory here, so ask for more than that through the bounds.
        val needed = 1048576
        val available = Runtime.getRuntime().maxMemory() / 1024
        org.junit.Assume.assumeTrue("this machine gives the test more than a gigabyte", available < needed)
        val threads = java.lang.management.ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        val from = threads.currentThreadAllocatedBytes
        failsWith<NotEnoughMemoryException>("derive", "Use your recovery phrase") {
            ObscuraCrypto.deriveKekFromPassword("x", ByteArray(32), needed, 1, 1)
        }
        // Not even tried. On a phone a full heap ends the app wherever it happens to be, so catching it is too late.
        assertTrue("it took memory before it gave up", threads.currentThreadAllocatedBytes - from < 1_000_000)
        assertTrue("the phone's own costs always fit", ObscuraCrypto.hasRoomFor(VaultExporter.PHONE_EXPORT_ARGON2.memoryKiB))
    }

    @Test
    fun `header flags are reserved and names cannot climb`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        vault.write("a.txt", "x")
        failsWith<FormatException>("climb") { vault.write("../../x.txt", "x") }
        assertEquals("a.txt", vault.names())
        val stored = objectOf(memory, vault, "", "a.txt")
        memory.put(stored, memory.get(stored).also { it[11] = 1 })
        failsWith<FormatException>("read") { vault.readFile("a.txt") }
    }

    @Test
    fun `dates are written the same in every language`() {
        val previous = java.util.Locale.getDefault()
        try {
            for (tag in listOf("en-US", "fi-FI", "th-TH-u-ca-buddhist-nu-thai", "ar-SA-u-nu-arab", "fa-IR-u-nu-arabext")) {
                java.util.Locale.setDefault(java.util.Locale.forLanguageTag(tag))
                val vault = newVault(MemoryBackend())
                vault.write("a.txt", "x")
                val item = Trash.move(vault, "a.txt")
                val record = vault.text(".obscura/trash/${item.id}.json")
                val iso = Regex("\"20\\d\\d-\\d\\d-\\d\\dT\\d\\d:\\d\\d:\\d\\d\\.\\d{3}Z\"")
                assertEquals(tag, 1, iso.findAll(record).count())
                assertEquals(tag, 3, iso.findAll(vault.manifest.rawJson).count())
            }
        } finally {
            java.util.Locale.setDefault(previous)
        }
    }

    // ── names already in use (spec section 7.4) ─────────────────────────────

    @Test
    fun `a taken name is refused, stepped around or replaced, as asked`() {
        val vault = newVault(MemoryBackend())
        assertEquals("Camera/IMG_0001.jpg", vault.write("Camera/IMG_0001.jpg", "camera"))
        failsWith<AlreadyExistsException>("again") { vault.write("Camera/IMG_0001.jpg", "chat") }
        var reads = 0
        failsWith<AlreadyExistsException>("before the new file is read") {
            vault.writeFile("Camera/IMG_0001.jpg", 9, PatternInput(9) { reads++ })
        }
        assertEquals(0, reads)
        assertEquals("camera", vault.text("Camera/IMG_0001.jpg"))
        assertEquals("Camera/IMG_0001 (2).jpg", vault.write("Camera/IMG_0001.jpg", "chat", IfExists.RENAME))
        assertEquals("camera chat", vault.text("Camera/IMG_0001.jpg") + " " + vault.text("Camera/IMG_0001 (2).jpg"))
        vault.write("Camera/IMG_0001.jpg", "replaced", IfExists.REPLACE)
        assertEquals("replaced", vault.text("Camera/IMG_0001.jpg"))
    }

    @Test
    fun `a move never replaces a file`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        vault.write("a.txt", "a")
        vault.write("b.txt", "b")
        val before = snapshot(memory)
        failsWith<AlreadyExistsException>("move") { vault.moveFile("a.txt", "b.txt") }
        assertEquals(before, snapshot(memory))
        assertEquals("b (2).txt", vault.moveFile("a.txt", "b.txt", IfExists.RENAME))
        assertEquals("a b", vault.text("b (2).txt") + " " + vault.text("b.txt"))
        failsWith<NotFoundException>("gone") { vault.moveFile("a.txt", "c.txt") }
        assertEquals("b.txt", vault.moveFile("b.txt", "/b.txt"))
        assertEquals("b", vault.text("b.txt"))
    }

    @Test
    fun `many photos of one name at once are all kept`() = withFolder { folder ->
        for (backend in listOf(MemoryBackend(), FileSystemBackend(folder))) {
            val vault = newVault(backend)
            val used = ConcurrentLinkedQueue<String>()
            together(24) { used += vault.write("Camera/IMG.jpg", "photo $it", IfExists.RENAME) }
            assertEquals(24, used.toSet().size)
            assertEquals(24, vault.list("Camera").map { vault.text("Camera/${it.name}") }.toSet().size)
        }
    }

    @Test
    fun `a name another program takes during the write is not replaced`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        val mine = newVault(backend)
        val theirs = reopen(backend)
        failsWith<AlreadyExistsException>("write") {
            mine.writeFile("report.txt", 10, PatternInput(10) { if (!theirs.exists("report.txt")) theirs.write("report.txt", "theirs") })
        }
        assertEquals("theirs", mine.text("report.txt"))
        assertEquals(emptyList<String>(), folder.leftovers())
    }

    // ── two writers, one folder ─────────────────────────────────────────────

    @Test
    fun `a new folder with many first writers is one folder`() = withFolder { folder ->
        for ((backend, rounds) in listOf(MemoryBackend() to 20, FileSystemBackend(folder) to 20, SlowBackend() to 5)) {
            val vault = newVault(backend)
            for (round in 0 until rounds) {
                together(8) { vault.write("New $round/2026/$it.jpg", "x") }
                assertEquals("${backend.kind} round $round", 8, vault.list("New $round/2026").size)
                val ids = ConcurrentLinkedQueue<String>()
                together(8) { ids += vault.mkdirp("Made $round/2026") }
                assertEquals("${backend.kind} round $round", setOf(vault.mkdirp("Made $round/2026")), ids.toSet())
            }
        }
    }

    @Test
    fun `two devices that make the same folder share it`() {
        val store = MemoryBackend()
        newVault(store)
        val hooked = HookedBackend(store)
        val web = reopen(hooked)
        val phone = reopen(store)
        hooked.before = { operation, path ->
            if (operation == "put" && path.endsWith(".obsd")) {
                hooked.before = null
                phone.write("Trip/phone.jpg", "phone")
            }
        }
        web.write("Trip/web.jpg", "web")
        assertEquals("phone.jpg | web.jpg", web.names("Trip"))
    }

    // ── entries that cannot be read (spec section 7.5) ──────────────────────

    @Test
    fun `leftovers of a sync tool do not close a folder or stop an export`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        val vault = newVault(backend)
        vault.write("ab.txt", "a")
        vault.write("Sub/b.txt", "b")
        vault.write("Broken/c.txt", "c")

        // Names as the sync tools write them, and one that decodes to the same bytes as the real one: with 22 bytes in
        // it the last character has four bits to spare.
        val original = objectOf(backend, vault, "", "ab.txt")
        val stem = original.removeSuffix(".obs")
        val alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        val twin = stem.dropLast(1) + alphabet[alphabet.indexOf(stem.last()) + 1]
        val copies = listOf("$stem (1).obs", "$stem (PC's conflicted copy 2026-12-23).obs", "$stem-DESKTOP-AB12.obs", "$twin.obs")
        copies.forEach { backend.put(it, backend.get(original)) }
        val pointer = objectOf(backend, vault, "", "Sub")
        backend.put("${pointer.removeSuffix(".obsd")} (1).obsd", backend.get(pointer))

        val listing = vault.listDetailed()
        assertEquals("Broken | Sub | ab.txt", listing.entries.joinToString(" | ") { it.name })
        assertEquals(5, listing.unreadable.size)
        assertTrue(copies.all { it.substringAfterLast('/') in listing.unreadable })

        // A damaged pointer, a damaged file, and a large file that goes bad at its very end.
        fun damage(path: String) = backend.put(path, backend.get(path).also { it[it.size - 1] = (it.last().toInt() xor 1).toByte() })
        damage(objectOf(backend, vault, "", "Broken"))
        vault.write("bad.txt", "bad")
        damage(objectOf(backend, vault, "", "bad.txt"))
        for (name in listOf("large.bin", "good.bin")) vault.writeFile(name, 5_000_000, PatternInput(5_000_000))
        damage(objectOf(backend, vault, "", "large.bin"))

        val output = ByteArrayOutputStream()
        val summary = VaultExporter.export(vault, output)
        val archive = HashMap<String, Long>()
        ZipInputStream(ByteArrayInputStream(output.toByteArray())).use { zip ->
            while (true) {
                val entry = zip.nextEntry ?: break
                val sink = PatternOutput()
                zip.copyTo(sink)
                archive[entry.name] = sink.written
                if (entry.name == "good.bin") sink.assertIs("good.bin", 5_000_000)
            }
        }
        assertEquals(setOf("Broken/", "Sub/", "Sub/b.txt", "ab.txt", "good.bin"), archive.keys)
        assertEquals(8, summary.failures.size)
        assertTrue(listOf("Broken/", "bad.txt", "large.bin").all { path -> summary.failures.any { it.path == path } })
        assertEquals(5_000_002L, summary.bytes)
        failsWith<IntegrityException>("the folder says which one it is", "Broken") { vault.list("Broken") }
        failsWith<IntegrityException>("read") { vault.readFile("bad.txt") }
        failsWith<IntegrityException>("stream") { vault.readTo("large.bin", PatternOutput()) }
    }

    @Test
    fun `a full disk ends an export`() {
        val vault = newVault(MemoryBackend())
        vault.write("a.txt", "a")
        val full = object : OutputStream() {
            override fun write(b: Int) = throw IOException("disk full")
        }
        failsWith<IOException>("export") { VaultExporter.export(vault, full) }
    }

    // ── streaming ───────────────────────────────────────────────────────────

    @Test
    fun `files of every size stream out and in`() = withFolder { folder ->
        val vault = newVault(FileSystemBackend(folder))
        val chunk = ObscuraCrypto.DEFAULT_CHUNK_SIZE.toLong()
        for (size in listOf(0L, 1L, chunk - 1, chunk, chunk + 1, 3 * chunk + 5, 20 * chunk)) {
            vault.writeFile("$size.bin", size, PatternInput(size))
            val sink = PatternOutput()
            assertEquals(size, vault.readTo("$size.bin", sink))
            sink.assertIs("$size", size)
            PatternOutput().also { it.write(vault.readFile("$size.bin")) }.assertIs("$size in one piece", size)
            assertEquals(size, vault.sizeOf("$size.bin"))
            assertEquals(size, vault.list().single { it.name == "$size.bin" }.size)
        }
        assertNull(ObscuraCrypto.plaintextSizeOf(107, chunk.toInt()))
        assertNull(ObscuraCrypto.plaintextSizeOf(ObscuraCrypto.ciphertextSizeOf(chunk) + 8, chunk.toInt()))
    }

    @Test
    fun `a source that is not what it said stores nothing`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        val vault = newVault(backend)
        vault.write("state.json", "before")
        val before = snapshot(backend)
        failsWith<SourceChangedException>("short") { vault.writeFile("short.bin", 700_000, PatternInput(600_000)) }
        failsWith<SourceChangedException>("long") { vault.writeFile("long.bin", 700_000, PatternInput(700_001)) }
        failsWith<SourceChangedException>("not empty") { vault.writeFile("empty.bin", 0, PatternInput(1)) }
        failsWith<IOException>("fails") {
            vault.writeFile("fails.bin", 700_000, PatternInput(700_000) { if (it > 0) throw IOException("unplugged") })
        }
        failsWith<SourceChangedException>("replacing") { vault.writeFile("state.json", 6, PatternInput(5), IfExists.REPLACE) }
        assertEquals(before, snapshot(backend))
        assertEquals(emptyList<String>(), folder.leftovers())
    }

    @Test
    fun `memory does not follow the size of the file`() = withFolder { folder ->
        val vault = newVault(FileSystemBackend(folder))
        val size = 200_000_000L
        val threads = java.lang.management.ManagementFactory.getThreadMXBean() as com.sun.management.ThreadMXBean
        // Everything this thread allocates, freed or not. A phone's heap is a fraction of what a whole file needs.
        var from = threads.currentThreadAllocatedBytes
        vault.writeFile("video.mp4", size, PatternInput(size))
        val writing = threads.currentThreadAllocatedBytes - from
        from = threads.currentThreadAllocatedBytes
        val sink = PatternOutput()
        vault.readTo("video.mp4", sink)
        val reading = threads.currentThreadAllocatedBytes - from
        sink.assertIs("video", size)
        assertTrue("writing 200 MB allocated ${writing / 1_000_000} MB", writing < 50_000_000)
        assertTrue("reading 200 MB allocated ${reading / 1_000_000} MB", reading < 50_000_000)
    }

    @Test
    fun `ranges stop at the end of the file`() {
        val vault = newVault(MemoryBackend())
        val chunk = ObscuraCrypto.DEFAULT_CHUNK_SIZE.toLong()
        vault.writeFile("a.bin", chunk * 3, PatternInput(chunk * 3))
        vault.write("empty.bin", "")
        assertArrayEquals(ByteArray(10) { patternAt(chunk - 3 + it) }, vault.readRange("a.bin", chunk - 3, 10))
        assertArrayEquals(ByteArray(3) { patternAt(chunk * 3 - 3 + it) }, vault.readRange("a.bin", chunk * 3 - 3, 50))
        assertEquals(0, vault.readRange("a.bin", chunk * 3, 5).size)
        assertEquals(0, vault.readRange("a.bin", chunk * 9, 5).size)
        assertEquals(0, vault.readRange("empty.bin", 0, 5).size)
        assertEquals(0, vault.readRange("a.bin", 5, 0).size)
    }

    // ── renaming and deleting folders ───────────────────────────────────────

    @Test
    fun `renaming a folder keeps what is in it`() {
        val memory = MemoryBackend()
        val hooked = HookedBackend(memory)
        val vault = newVault(hooked)
        vault.write("Trip/2026/a.jpg", "a")
        vault.write("Trip/b.txt", "b")
        vault.mkdirp("Other")
        val objects = memory.list("").size

        vault.renameFolder("Trip", "Holiday")
        assertEquals("Holiday | Other", vault.names())
        assertEquals("a", vault.text("Holiday/2026/a.jpg"))
        assertEquals(objects, memory.list("").size)
        vault.renameFolder("Holiday/2026", "Other/2026")
        assertEquals("a", vault.text("Other/2026/a.jpg"))

        val before = snapshot(memory)
        failsWith<AlreadyExistsException>("taken") { vault.renameFolder("Holiday", "Other") }
        failsWith<ObscuraException>("into itself", "into itself") { vault.renameFolder("Other", "Other/2026/Other") }
        failsWith<NotFoundException>("missing") { vault.renameFolder("Nope", "Nope 2") }
        failsWith<ObscuraException>("internal") { vault.renameFolder(".obscura", "mine") }
        failsWith<ObscuraException>("top") { vault.renameFolder("", "mine") }
        hooked.before = { operation, _ ->
            if (operation == "delete") {
                hooked.before = null
                throw IOException("in use")
            }
        }
        failsWith<IOException>("the old name cannot be removed") { vault.renameFolder("Holiday", "Trip") }
        assertEquals(before, snapshot(memory))
    }

    @Test
    fun `deleting a folder moves its files to the trash`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        val before = memory.list("d/").size
        vault.write("Holiday/2026/a.jpg", "a")
        vault.write("Holiday/b.txt", "b")
        vault.mkdirp("Holiday/Empty")
        val progress = ArrayList<Int>()
        val result = Trash.moveFolder(vault, "Holiday") { progress += it }
        assertEquals(listOf(1, 2), progress)
        assertEquals(emptyList<Failure>(), result.failures)
        assertEquals(".obscura", vault.names())
        assertEquals(listOf("Holiday/2026/a.jpg", "Holiday/b.txt"), Trash.list(vault).map { it.originalPath }.sortedBy { it })
        // What is left is the trash: its two folders with a pointer and a marker each, two files and two records.
        assertEquals(before + 4 + 4, memory.list("d/").size)
        result.items.forEach { Trash.restore(vault, it.id) }
        assertEquals("a b", vault.text("Holiday/2026/a.jpg") + " " + vault.text("Holiday/b.txt"))
    }

    @Test
    fun `a folder with something left in it stays`() {
        val memory = MemoryBackend()
        val hooked = HookedBackend(memory)
        val vault = newVault(hooked)
        vault.write("Holiday/2026/a.jpg", "a")
        val conflict = objectOf(memory, vault, "Holiday/2026", "a.jpg")
        memory.put("${conflict.removeSuffix(".obs")} (1).obs", memory.get(conflict))
        var result = Trash.moveFolder(vault, "Holiday")
        assertEquals("Its name could not be read.", result.failures.single().reason)
        assertEquals("2026", vault.names("Holiday"))

        // A file on its way into a folder that is being deleted.
        vault.mkdirp("Inbox")
        var during: Trash.FolderResult? = null
        vault.writeFile("Inbox/late.txt", 5, PatternInput(5) { if (during == null) during = Trash.moveFolder(vault, "Inbox") })
        assertEquals(1, during!!.failures.size)
        assertEquals("late.txt", vault.names("Inbox"))

        // The same from another device: it adds a file after this one found the folder empty.
        val phone = reopen(memory)
        vault.mkdirp("Shared")
        hooked.before = { operation, path ->
            if (operation == "delete" && path.endsWith(".obsd")) {
                hooked.before = null
                phone.write("Shared/phone.jpg", "p")
            }
        }
        result = Trash.moveFolder(vault, "Shared")
        assertEquals(1, result.failures.size)
        assertEquals("phone.jpg", vault.names("Shared"))
    }

    // ── keys (spec section 4.1) ─────────────────────────────────────────────

    private fun opens(backend: StorageBackend, vararg passwords: String) =
        passwords.map { ObscuraVault.unlockWithPassword(backend, it) != null }

    private fun opensWith(backend: StorageBackend, vararg secrets: ByteArray) =
        secrets.map { ObscuraVault.unlockWithRecovery(backend, ObscuraVault.readManifest(backend), it) != null }

    @Test
    fun `two key changes in a row both hold`() {
        val memory = MemoryBackend()
        val created = ObscuraVault.create(memory, "first", FAST)
        val vault = created.vault
        vault.write("a.txt", "x")
        Keyring.changePassword(vault, "first", "second", FAST)
        val phrase = ObscuraCrypto.randomBytes(32)
        Keyring.setRecoveryPhrase(vault, phrase)
        assertEquals(listOf(false, true), opens(memory, "first", "second"))
        assertEquals(listOf(false, true), opensWith(memory, created.recoveryCode, phrase))
        Keyring.changePassword(vault, "second", "third", FAST)
        assertEquals(listOf(false, true), opens(memory, "second", "third"))
        assertEquals(listOf(true), opensWith(memory, phrase))
        assertEquals(listOf("password", "recovery"), vault.manifest.keyWraps.map { it.type }.sorted())
        assertEquals("x", reopen(memory, "third").text("a.txt"))

        // Two sessions, as on two devices.
        val other = reopen(memory, "third")
        Keyring.changePassword(vault, "third", "fourth", FAST)
        val latest = ObscuraCrypto.randomBytes(32)
        Keyring.setRecoveryPhrase(other, latest)
        assertEquals(listOf(false, true), opens(memory, "third", "fourth"))
        assertEquals(listOf(false, true), opensWith(memory, phrase, latest))

        val before = snapshot(memory)
        failsWith<WrongPasswordException>("wrong current") { Keyring.changePassword(vault, "third", "fifth", FAST) }
        assertEquals(before, snapshot(memory))
    }

    @Test
    fun `a forgotten password is replaced with the phrase`() {
        val memory = MemoryBackend()
        val created = ObscuraVault.create(memory, "forgotten", FAST)
        created.vault.write("a.txt", "x")
        // Opened with the phrase, as by someone who has nothing else.
        val vault = ObscuraVault.unlockWithRecovery(memory, ObscuraVault.readManifest(memory), created.recoveryCode)!!

        val before = snapshot(memory)
        failsWith<WrongPhraseException>("another phrase", "not the one for this vault") { Keyring.resetPassword(vault, ByteArray(32) { 7 }, "new", FAST) }
        assertEquals("nothing was changed", before, snapshot(memory))

        Keyring.resetPassword(vault, created.recoveryCode, "new", FAST)
        assertEquals(listOf(false, true), opens(memory, "forgotten", "new"))
        assertEquals("the phrase still opens it", listOf(true), opensWith(memory, created.recoveryCode))
        assertEquals(listOf("password", "recovery"), vault.manifest.keyWraps.map { it.type })
        assertEquals("x", reopen(memory, "new").text("a.txt"))

        // A phrase that was replaced on another device proves nothing any more.
        val latest = ObscuraCrypto.randomBytes(32)
        Keyring.setRecoveryPhrase(reopen(memory, "new"), latest)
        failsWith<WrongPhraseException>("a replaced phrase") { Keyring.resetPassword(vault, created.recoveryCode, "newer", FAST) }
        Keyring.resetPassword(vault, latest, "newer", FAST)
        assertEquals(listOf(false, true), opens(memory, "new", "newer"))
    }

    @Test
    fun `fields this build does not know survive a change`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        val extra = """"x-future": {"keep": [1.5, "tw\"o", null, true, {"deep": -3}], "empty": {}, "none": []}, "format""""
        memory.put(
            VaultManifest.MANIFEST_PATH,
            vault.manifest.rawJson.replaceFirst("\"format\"", extra).replaceFirst("\"type\"", "\"x-note\": \"mine\", \"type\"").toByteArray(),
        )
        val before = ObscuraJson.parseObject(ObscuraVault.readManifest(memory).rawJson)
        Keyring.setRecoveryPhrase(vault, ByteArray(32))
        val after = ObscuraJson.parseObject(ObscuraVault.readManifest(memory).rawJson)
        assertEquals(before["x-future"], after["x-future"])
        assertTrue("\"x-note\": \"mine\"" in vault.manifest.rawJson)
    }

    @Test
    fun `the last way in cannot be removed`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        val password = vault.manifest.wrapOfType("password")!!.id
        Keyring.removeWrap(vault, vault.manifest.wrapOfType("recovery")!!.id)
        failsWith<ObscuraException>("only one", "only way into the vault") { Keyring.removeWrap(vault, password) }
        vault.updateManifest { manifest ->
            @Suppress("UNCHECKED_CAST")
            val wraps = manifest["keyWraps"] as MutableList<Map<String, Any?>>
            wraps += wraps[0] + mapOf("id" to "wrp_device", "type" to "device")
        }
        failsWith<ObscuraException>("only a device", "Only device keys") { Keyring.removeWrap(vault, password) }
        assertEquals(listOf(true), opens(memory, PASSWORD))
        Keyring.removeWrap(vault, "wrp_device")
        failsWith<NotFoundException>("gone") { Keyring.removeWrap(vault, "wrp_device") }
        failsWith<ObscuraException>("no phrase", "no recovery phrase") { opensWith(memory, ByteArray(32)) }
    }

    @Test
    fun `a folder that now holds another vault, or none, is left alone`() {
        val memory = MemoryBackend()
        val vault = newVault(memory)
        val foreign = MemoryBackend().also { newVault(it) }
        memory.put(VaultManifest.MANIFEST_PATH, foreign.get(VaultManifest.MANIFEST_PATH))
        val before = snapshot(memory)
        failsWith<ObscuraException>("another vault", "different vault") { Keyring.setRecoveryPhrase(vault, ByteArray(32)) }
        assertEquals(before, snapshot(memory))
        memory.delete(VaultManifest.MANIFEST_PATH)
        failsWith<ManifestMissingException>("write") { vault.write("b.txt", "x") }
        failsWith<ManifestMissingException>("mkdirp") { vault.mkdirp("B") }
        failsWith<ManifestMissingException>("change") { Keyring.setRecoveryPhrase(vault, ByteArray(32)) }
        assertFalse(memory.list("d/").any { it.endsWith(".obs") })
    }

    @Test
    fun `half a surrogate pair means the same here as elsewhere`() {
        // U+FFFD in UTF-8, as the browser and .NET write it. The JDK would write a question mark.
        assertEquals("626164efbfbd61", ObscuraCrypto.toHex(ObscuraCrypto.utf8("bad\uD800a")))
        assertEquals("f09f9880", ObscuraCrypto.toHex(ObscuraCrypto.utf8("\uD83D\uDE00")))
        val vault = newVault(MemoryBackend())
        vault.write("bad\uD800a", "x")
        assertEquals("bad\uFFFDa", vault.names())
    }
}
