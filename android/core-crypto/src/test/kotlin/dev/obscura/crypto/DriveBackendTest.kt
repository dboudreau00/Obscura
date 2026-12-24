package dev.obscura.crypto

import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayOutputStream

/** [DriveBackend] against [FakeDrive]. Nothing here has talked to Google. */
class DriveBackendTest {
    private val drive = FakeDrive()
    private val backend = drive.client()

    @After
    fun stop() = drive.close()

    private fun bytes(text: String) = text.toByteArray()
    private fun pattern(size: Int) = ByteArray(size) { patternAt(it.toLong()) }
    private fun count(pattern: String) = drive.requests.count { Regex(pattern).containsMatchIn(it) }
    private fun trouble(on: String, status: Int, reason: String = "", retryAfter: String? = null, landed: Boolean = false, times: Int = 1) {
        drive.troubles += FakeDrive.Trouble(Regex(on), status, reason, retryAfter, landed, times)
    }

    // ── the ordinary case ───────────────────────────────────────────────────

    @Test
    fun `stores, reads, lists and deletes`() {
        backend.put("d/AB/CDEF/file.obs", bytes("encrypted-bytes"))
        assertArrayEquals(bytes("encrypted-bytes"), backend.get("d/AB/CDEF/file.obs"))
        assertArrayEquals(bytes("encrypted"), backend.get("d/AB/CDEF/file.obs", 0L..8L))
        assertArrayEquals(bytes("bytes"), backend.get("d/AB/CDEF/file.obs", 10L..999L))
        assertEquals(0, backend.get("d/AB/CDEF/file.obs", 500L..999L).size)
        assertEquals(15L, backend.stat("d/AB/CDEF/file.obs"))
        assertNull(backend.stat("d/AB/CDEF/nope.obs"))
        assertNull(backend.stat("d/ZZ/nope.obs"))
        failsWith<NotFoundException>("missing") { backend.get("d/AB/CDEF/never.obs") }

        backend.put("d/AB/CDEF/second.obs", bytes("two"))
        backend.put("d/AB/OTHER/third.obs", bytes("three"))
        backend.put("top.json", bytes("{}"))
        assertEquals(listOf("d/AB/CDEF/file.obs", "d/AB/CDEF/second.obs"), backend.list("d/AB/CDEF/"))
        // The integrity check compares the whole store with the tree. One level was all it used to get here.
        assertEquals(listOf("d/AB/CDEF/file.obs", "d/AB/CDEF/second.obs", "d/AB/OTHER/third.obs", "top.json"), backend.list(""))
        assertEquals(emptyList<String>(), backend.list("d/ZZ/NOPE/"))
        assertEquals(listOf(15L, 3L), backend.listObjects("d/AB/CDEF/").map { it.size })
        assertEquals("one folder each for Obscura, d, AB, CDEF and OTHER", 5, drive.stored.values.count { it.mimeType.endsWith("folder") })

        backend.delete("d/AB/CDEF/second.obs")
        backend.delete("d/AB/CDEF/second.obs")
        assertEquals(listOf("d/AB/CDEF/file.obs"), backend.list("d/AB/CDEF/"))
    }

    @Test
    fun `looking for a vault does not make a folder`() {
        assertNull(backend.stat(VaultManifest.MANIFEST_PATH))
        assertEquals(emptyList<String>(), backend.list("d/"))
        assertEquals(VaultState.NONE, ObscuraVault.inspect(backend).state)
        assertEquals(0, drive.stored.size)
    }

    @Test
    fun `replacing keeps the file and its id`() {
        backend.put("a.obs", bytes("one"))
        val id = drive.named("a.obs").single().id
        backend.put("a.obs", bytes("two"))
        assertEquals(id, drive.named("a.obs").single().id)
        assertArrayEquals(bytes("two"), backend.get("a.obs"))
        failsWith<AlreadyExistsException>("not asked to") { backend.put("a.obs", bytes("three").inputStream(), 5, replace = false) }
        assertArrayEquals(bytes("two"), backend.get("a.obs"))
    }

    @Test
    fun `quotes in a name survive the query`() {
        val quoted = drive.client(root = "Obscura's \\ \"folder\"")
        quoted.put("odd/it's a \\ name.obs", bytes("quoted"))
        assertArrayEquals(bytes("quoted"), quoted.get("odd/it's a \\ name.obs"))
        assertEquals(listOf("odd/it's a \\ name.obs"), quoted.list("odd/"))
    }

    // ── moving ──────────────────────────────────────────────────────────────

    @Test
    fun `a move changes the name and the folder, not the bytes`() {
        backend.put("d/AA/a.obs", bytes("a"))
        backend.put("d/BB/b.obs", bytes("b"))
        val id = drive.named("a.obs").single().id
        drive.requests.clear()
        backend.move("d/AA/a.obs", "d/CC/moved.obs")
        assertEquals("no content travels", 0, count("alt=media|/upload"))
        assertEquals(id, drive.named("moved.obs").single().id)
        assertEquals(listOf("d/BB/b.obs", "d/CC/moved.obs"), backend.list("d/"))
        backend.move("d/CC/moved.obs", "d/CC/again.obs")
        assertArrayEquals(bytes("a"), backend.get("d/CC/again.obs"))

        failsWith<AlreadyExistsException>("occupied") { backend.move("d/CC/again.obs", "d/BB/b.obs") }
        failsWith<NotFoundException>("missing") { backend.move("d/CC/nope.obs", "d/BB/c.obs") }
        assertEquals(listOf("d/BB/b.obs", "d/CC/again.obs"), backend.list("d/"))
    }

    @Test
    fun `a move whose answer was lost is not an error`() {
        backend.put("d/AA/a.obs", bytes("a"))
        // The repeat fails: the old parent it names is not a parent any more.
        trouble("^PATCH", 503, landed = true)
        backend.move("d/AA/a.obs", "d/BB/b.obs")
        assertEquals(listOf("d/BB/b.obs"), backend.list("d/"))

        trouble("^PATCH", 403, "insufficientFilePermissions")
        failsWith<StorageException>("refused", "insufficientFilePermissions") { backend.move("d/BB/b.obs", "d/AA/a.obs") }
        assertEquals(listOf("d/BB/b.obs"), backend.list("d/"))
    }

    // ── trouble that passes ─────────────────────────────────────────────────

    @Test
    fun `every passing error is waited out, for every kind of request`() {
        backend.put("d/AA/a.obs", bytes("a"))
        val passing = listOf(403 to "rateLimitExceeded", 403 to "userRateLimitExceeded", 429 to "rateLimitExceeded", 500 to "", 502 to "", 503 to "", 504 to "", 0 to "")
        for ((status, reason) in passing) {
            for ((on, act) in mapOf<String, () -> Unit>(
                "^GET /files " to { assertEquals(1L, backend.stat("d/AA/a.obs")) },
                "alt=media" to { assertArrayEquals(bytes("a"), backend.get("d/AA/a.obs")) },
                "uploadType=multipart" to { backend.put("d/AA/new-$status-$reason.obs", bytes("n")) },
                "uploadType=media" to { backend.put("d/AA/a.obs", bytes("a")) },
                "^DELETE" to { backend.delete("d/AA/new-$status-$reason.obs") },
                "^PATCH /files" to { backend.move("d/AA/a.obs", "d/BB/a.obs"); backend.move("d/BB/a.obs", "d/AA/a.obs") },
            )) {
                drive.waits.clear()
                trouble(on, status, reason)
                act()
                assertEquals("$status $reason on $on was met", 0, drive.troubles.last().times)
                // The JDK itself repeats a request without a body when a connection it had kept open turns out dead.
                assertTrue("$status $reason on $on: ${drive.waits}", drive.waits.size == 1 || status == 0 && drive.waits.isEmpty())
                assertTrue("a second or a little more: ${drive.waits}", drive.waits.all { it in 1000..2000 })
            }
        }
        assertEquals("d/AA/a.obs", backend.list("").single())
    }

    @Test
    fun `waits grow, follow Google when it says how long, and end`() {
        backend.put("a.obs", bytes("a"))
        drive.waits.clear()
        trouble("alt=media", 503, times = 4)
        backend.get("a.obs")
        assertEquals(listOf(1L, 2L, 4L, 8L), drive.waits.zip(listOf(1000, 2000, 4000, 8000)).map { (wait, least) -> if (wait in least..least + 1000) least / 1000L else -wait })

        drive.waits.clear()
        trouble("alt=media", 429, "rateLimitExceeded", retryAfter = "7")
        backend.get("a.obs")
        assertEquals(listOf(7000L), drive.waits)

        drive.requests.clear()
        trouble("alt=media", 503, times = 100)
        failsWith<StorageException>("busy", "busy") { backend.get("a.obs") }
        assertEquals(6, count("alt=media"))
        drive.troubles.clear()
        trouble("alt=media", 0, times = 100)
        failsWith<StorageException>("offline", "cannot be reached") { backend.get("a.obs") }
    }

    @Test
    fun `without any connection it is said within seconds`() {
        val drive = FakeDrive()
        val client = drive.client()
        drive.close()
        failsWith<StorageException>("offline", "cannot be reached") { client.stat("vault.obscura.json") }
        assertEquals("two short waits", 2, drive.waits.size)
        assertTrue(drive.waits.sum() < 6_000)
    }

    @Test
    fun `what waiting cannot fix is said at once and in words`() {
        backend.put("a.obs", bytes("a"))
        for ((reason, saying) in mapOf("storageQuotaExceeded" to "Drive is full", "dailyLimitExceeded" to "daily limit", "domainPolicy" to "domainPolicy")) {
            drive.waits.clear()
            trouble("alt=media", 403, reason)
            failsWith<StorageException>(reason, saying) { backend.get("a.obs") }
            assertEquals(reason, 0, drive.waits.size)
        }
    }

    @Test
    fun `an expired token is replaced once, and then the user is asked`() {
        val asked = ArrayList<String?>()
        var tokens = listOf("old", "fresh")
        drive.token = "old"
        val client = drive.client(accessToken = { refused ->
            asked += refused
            if (refused != null) tokens = tokens - refused
            tokens.first()
        })
        client.put("a.obs", bytes("a"))
        drive.token = "fresh"
        asked.clear()
        assertArrayEquals(bytes("a"), client.get("a.obs"))
        assertEquals("the refused token is handed back once", listOf("old"), asked.filterNotNull())

        drive.token = "someone else's"
        tokens = listOf("fresh", "also refused")
        failsWith<SignInRequiredException>("no good token") { client.get("a.obs") }
        assertEquals("nothing is waited for", 0, drive.waits.size)
    }

    @Test
    fun `a create whose answer was lost makes one file`() {
        backend.put("warm.obs", bytes("x"))
        for (status in listOf(0, 503)) {
            trouble("^POST /upload uploadType=multipart", status, landed = true)
            backend.put("d$status/a.obs", bytes("a"))
            assertEquals(1, drive.named("a.obs").count { it.parents.single() == drive.named("d$status").single().id })
            trouble("^POST /files ", status, landed = true)
            backend.put("new$status/b.obs", bytes("b"))
            assertEquals(1, drive.named("new$status").size)
        }
        // 409 is looked up, not believed: here the id is in use and no such file can be found.
        trouble("^POST /upload uploadType=multipart", 409, "fileIdInUse")
        failsWith<NotFoundException>("no file behind the conflict") { backend.put("ghost.obs", bytes("g")) }
    }

    // ── large files ─────────────────────────────────────────────────────────

    private fun putLarge(name: String, size: Long = 9_500_000) = backend.put(name, PatternInput(size), size)

    private fun assertLarge(name: String, size: Long = 9_500_000) {
        val sink = PatternOutput()
        backend.open(name).use { it.copyTo(sink) }
        sink.assertIs(name, size)
        assertEquals(1, drive.named(name).size)
    }

    @Test
    fun `a large file goes up in pieces and comes down in windows`() {
        putLarge("large.obs")
        assertEquals("three pieces of at most 4 MiB", 3, count("^PUT /session"))
        drive.requests.clear()
        assertLarge("large.obs")
        assertEquals(3, count("alt=media"))
        val id = drive.named("large.obs").single().id
        putLarge("large.obs", 6_000_000)
        assertEquals(id, drive.named("large.obs").single().id)
        assertLarge("large.obs", 6_000_000)
    }

    @Test
    fun `an upload goes on from what Google has`() {
        // Google takes part of each piece.
        drive.acceptAtMost = 1024 * 1024
        putLarge("partly.obs")
        assertLarge("partly.obs")
        assertEquals("progress is not trouble", 0, drive.waits.size)
        drive.acceptAtMost = Int.MAX_VALUE

        // The connection drops, before or after the piece arrived, in the first, a middle and the last piece.
        for ((n, on) in listOf("bytes 0-", "bytes 4194304-", "bytes 8388608-").withIndex()) {
            for (landed in listOf(false, true)) {
                for (status in listOf(0, 503)) {
                    drive.requests.clear()
                    trouble("^PUT /session.*\\[$on", status, landed = landed)
                    putLarge("$n-$landed-$status.obs")
                    assertLarge("$n-$landed-$status.obs")
                    assertEquals("asks how much arrived", 1, count("bytes \\*/9500000"))
                    val sent = drive.requests.mapNotNull { Regex(", (\\d+) bytes]").find(it)?.groupValues?.get(1)?.toLong() }.sum()
                    assertTrue("sends at most one piece twice, sent $sent", sent <= 9_500_000 + 4 * 1024 * 1024)
                }
            }
        }
    }

    @Test
    fun `an upload that cannot be finished leaves nothing behind`() {
        trouble("^PUT /session.*\\[bytes 4194304-", 503, times = 100)
        failsWith<StorageException>("gives up") { putLarge("never.obs") }
        drive.troubles.clear()
        assertNull(backend.stat("never.obs"))

        drive.requests.clear()
        drive.onRequest = { if ("/session/" in it && count("bytes 4194304-") == 1) drive.forgetSessions() }
        failsWith<StorageException>("the session expired", "interrupted for too long") { putLarge("expired.obs") }
        drive.onRequest = {}
        assertNull(backend.stat("expired.obs"))

        failsWith<SourceChangedException>("the source is short") { backend.put("short.obs", PatternInput(9_000_000), 9_500_000) }
        failsWith<SourceChangedException>("the source is long") { backend.put("long.obs", PatternInput(9_500_001), 9_500_000) }
        failsWith<SourceChangedException>("a small one too") { backend.put("small.obs", PatternInput(11), 10) }
        assertEquals(emptyList<String>(), backend.list(""))
    }

    @Test
    fun `a lock during a large upload stores nothing`() {
        val vault = newVault(backend)
        val before = drive.stored.size
        failsWith<VaultLockedException>("write") {
            vault.writeFile("video.mp4", 9_000_000, PatternInput(9_000_000) { if (it > 5_000_000) vault.lock() })
        }
        assertTrue("pieces had gone up already", count("^PUT /session") > 0)
        assertEquals(before, drive.stored.size)
    }

    // ── a store that is not tidy ────────────────────────────────────────────

    @Test
    fun `lists are read to the last page`() {
        drive.pageLimit = 2
        repeat(7) { backend.put("d/AA/$it.obs", bytes("$it")) }
        assertEquals(7, backend.list("d/AA/").size)
        assertEquals(7, drive.client().list("").size)
        assertArrayEquals(bytes("6"), drive.client().get("d/AA/6.obs"))
    }

    @Test
    fun `of two files with one name every device takes the oldest`() {
        backend.put("d/AA/a.obs", bytes("first"))
        val folder = drive.named("AA").single().id
        drive.add("a.obs", folder, bytes("second"))
        drive.add("a.obs", folder, bytes("third!"))
        drive.pageLimit = 1
        for (client in listOf(backend, drive.client())) {
            assertArrayEquals(bytes("first"), client.get("d/AA/a.obs"))
            assertEquals(listOf(StoredObject("d/AA/a.obs", 5)), client.listObjects("d/AA/").map { it.copy(modified = null) })
        }
    }

    @Test
    fun `of two root folders the one with the vault is used`() {
        val folder = "application/vnd.google-apps.folder"
        drive.add("Obscura", null, mimeType = folder)
        val right = drive.add("Obscura", null, mimeType = folder)
        drive.add(VaultManifest.MANIFEST_PATH, right.id, bytes("{}"))
        assertArrayEquals(bytes("{}"), backend.get(VaultManifest.MANIFEST_PATH))
        assertEquals(right.id, backend.rootFolderId)

        val third = drive.add("Obscura", null, mimeType = folder)
        drive.add(VaultManifest.MANIFEST_PATH, third.id, bytes("{}"))
        failsWith<StorageException>("two vaults", "each holds a vault") { drive.client().stat(VaultManifest.MANIFEST_PATH) }
        // A device that remembers its folder is not confused by a later one, and says so when its own is gone.
        val remembering = drive.client(knownRootId = right.id)
        assertEquals(2L, remembering.stat(VaultManifest.MANIFEST_PATH))
        right.trashed = true
        failsWith<StorageGoneException>("in Drive's trash") { drive.client(knownRootId = right.id).stat(VaultManifest.MANIFEST_PATH) }
    }

    @Test
    fun `new files that listings do not show yet are still found, and deleted ones are not`() {
        drive.hideNewFor = 6
        backend.put("d/AA/a.obs", bytes("a"))
        assertArrayEquals(bytes("a"), backend.get("d/AA/a.obs"))
        backend.put("d/AA/b.obs", bytes("b"))
        assertEquals("no second folder was made", 1, drive.named("AA").size)
        backend.move("d/AA/b.obs", "d/AA/c.obs")
        assertArrayEquals(bytes("b"), backend.get("d/AA/c.obs"))
        assertNull(backend.stat("d/AA/b.obs"))
        backend.delete("d/AA/c.obs")
        assertNull(backend.stat("d/AA/c.obs"))
    }

    @Test
    fun `revisions are all listed and the current one is known by its id`() {
        repeat(5) { backend.put("a.obs", bytes("version $it")) }
        val file = drive.named("a.obs").single()
        drive.pageLimit = 2
        val revisions = backend.listRevisions(file.id)
        assertEquals(5, revisions.size)
        assertEquals(file.head, revisions.single { it.isHead }.id)
        revisions.filter { !it.isHead }.forEach { backend.deleteRevision(file.id, it.id) }
        assertEquals(1, backend.listRevisions(file.id).size)
        failsWith<StorageException>("the current one cannot go") { backend.deleteRevision(file.id, file.head) }
    }

    // ── a whole vault ───────────────────────────────────────────────────────

    @Test
    fun `a vault lives through its life on a busy Drive`() {
        drive.pageLimit = 3
        drive.hideNewFor = 1
        // Every ninth request fails in one of the ways above.
        var n = 0
        drive.onRequest = {
            if (++n % 9 == 0) trouble(".", listOf(403, 503, 0)[n / 9 % 3], if (n / 9 % 3 == 0) "userRateLimitExceeded" else "", landed = n % 2 == 0)
        }
        val vault = newVault(backend)
        vault.write("Photos/2026/a.jpg", "a")
        vault.write("Photos/2026/a.jpg", "a again", IfExists.RENAME)
        vault.writeFile("Photos/video.mp4", 6_000_000, PatternInput(6_000_000))
        vault.renameFolder("Photos", "Pictures")
        val item = Trash.move(vault, "Pictures/2026/a.jpg")
        assertEquals("a (2).jpg", vault.names("Pictures/2026"))
        assertEquals("Pictures/2026/a.jpg", Trash.restore(vault, item.id))
        Keyring.changePassword(vault, PASSWORD, "another", FAST)
        drive.onRequest = {}

        val phone = reopen(drive.client(), "another")
        assertEquals("2026 | video.mp4", phone.names("Pictures"))
        assertEquals("a / a again", phone.text("Pictures/2026/a.jpg") + " / " + phone.text("Pictures/2026/a (2).jpg"))
        PatternOutput().also { phone.readTo("Pictures/video.mp4", it) }.assertIs("video", 6_000_000)
        assertEquals(patternAt(5_000_000), phone.readRange("Pictures/video.mp4", 5_000_000, 1)[0])
        assertEquals(3, VaultExporter.export(phone, ByteArrayOutputStream()).files)
        assertEquals(3, Trash.moveFolder(phone, "Pictures").items.size)
        assertEquals(".obscura", vault.names())
        assertTrue("the trouble was real", drive.waits.size > 5)
    }

    @Test
    fun `nothing is stored in a folder that was deleted on another device`() {
        val vault = newVault(backend)
        vault.write("first.txt", "first")
        drive.named("Obscura").single().trashed = true
        val before = drive.stored.size
        failsWith<ManifestMissingException>("a deleted vault") { vault.write("second.txt", "second") }
        assertEquals("nothing was made in it", before, drive.stored.size)
        drive.named("Obscura").single().trashed = false
        assertEquals("first", vault.text("first.txt"))
    }

    @Test
    fun `two devices that make a folder at the same moment share it`() {
        newVault(backend)
        val web = reopen(drive.client())
        val phone = reopen(drive.client())
        var acted = false
        drive.onRequest = { line ->
            // The web is about to store its pointer. It has already seen that there is none.
            if (!acted && line.startsWith("POST /upload")) {
                acted = true
                phone.write("Trip/phone.jpg", "phone")
            }
        }
        web.write("Trip/web.jpg", "web")
        assertEquals("both made a pointer", 2, drive.stored.values.count { it.name.endsWith(".obsd") })
        assertEquals("phone.jpg | web.jpg", web.names("Trip"))
        assertEquals("phone.jpg | web.jpg", phone.names("Trip"))
    }
}
