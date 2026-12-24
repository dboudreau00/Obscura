package dev.obscura.crypto

import dev.obscura.crypto.CameraRoll.End
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.time.Instant
import java.time.ZoneOffset

/** A phone with photos in it, some of them with the place they were taken. */
private class FakePhone(override var keepsLocations: Boolean = true) : MediaSource {
    class Photo(val item: MediaItem, val content: ByteArray, val hasLocation: Boolean)

    val photos = LinkedHashMap<String, Photo>()
    val items get() = photos.values.map { it.item }

    /** Where in the file the location is. */
    var placeAt = 300

    /** Items whose content cannot be read, and why. */
    val broken = HashMap<String, Exception>()
    var onRead: (MediaItem) -> Unit = {}

    fun add(
        name: String, content: String = name, at: String = "2026-08-15T12:00:00Z", location: Boolean = false, id: Int = photos.size,
    ): MediaItem {
        val item = MediaItem("v1|external|$id|$id", name, Instant.parse(at).epochSecond)
        photos[item.key] = Photo(item, content.padEnd(600, '.').toByteArray(), location)
        return item
    }

    /** The same length with zeros where the location was, as Android does it. */
    fun content(item: MediaItem, withLocation: Boolean): ByteArray {
        val photo = photos.getValue(item.key)
        return if (photo.hasLocation && !withLocation) photo.content.copyOf().also { it.fill(0, placeAt, placeAt + 20) } else photo.content
    }

    /** Android wipes places from videos that its own reader does not see there. */
    override fun hasLocation(item: MediaItem): Boolean {
        check(keepsLocations) { "without leave the answer means nothing" }
        return photos.getValue(item.key).hasLocation && !item.name.endsWith(".mp4")
    }

    override fun open(item: MediaItem): OpenMedia {
        broken[item.key]?.let { throw it }
        val content = content(item, keepsLocations)
        return OpenMedia(content.size.toLong(), object : InputStream() {
            private val inner = ByteArrayInputStream(content)
            override fun read(): Int = inner.read()
            override fun read(b: ByteArray, off: Int, len: Int): Int {
                onRead(item)
                return inner.read(b, off, len)
            }
        })
    }
}

private class MemoryLedger : BackupLedger {
    val stored = LinkedHashMap<String, Boolean>()
    val repeats = HashSet<String>()
    val failures = LinkedHashMap<String, FailedItem>()

    /** Called before anything is noted down, to pull the plug right there. */
    var before: () -> Unit = {}

    override fun stored() = stored.keys.toSet()
    override fun toRepeat() = repeats.toSet()
    override fun failed() = failures.toMap()
    override fun recordStored(key: String, withLocation: Boolean) {
        before()
        stored[key] = withLocation
        repeats -= key
        failures -= key
    }

    override fun recordFailure(key: String, reason: String) {
        failures[key] = FailedItem(reason, (failures[key]?.tries ?: 0) + 1)
    }
}

class CameraRollTest {
    private val phone = FakePhone()
    private val ledger = MemoryLedger()
    private val backend = HookedBackend(MemoryBackend())
    private var vault: ObscuraVault? = newVault(backend)

    private fun run(isStopped: () -> Boolean = { false }): End =
        CameraRoll.run(phone.items, phone, ledger, { vault?.takeUnless { it.isLocked } }, isStopped, zone = ZoneOffset.UTC)

    private fun unlock() = reopen(backend).also { vault = it }

    private fun stored(folder: String = "Camera Roll/2026/08") = unlock().names(folder)

    /** Every photo has a copy with exactly its content somewhere in the vault. */
    private fun assertAllSafe(withLocation: Boolean = true) {
        val vault = unlock()
        val contents = HashSet<String>()
        fun walk(folder: String) {
            for (entry in vault.list(folder)) {
                val path = if (folder.isEmpty()) entry.name else "$folder/${entry.name}"
                if (entry.isDirectory) walk(path) else contents += vault.text(path)
            }
        }
        walk("")
        val missing = phone.items.filter { String(phone.content(it, withLocation)) !in contents }
        assertEquals("photos that are not in the vault", emptyList<String>(), missing.map { it.name })
    }

    @Test
    fun `an interrupted run loses nothing that shares a second with the last photo`() {
        repeat(200) { phone.add("BURST_%04d.jpg".format(it), at = "2026-08-15T12:00:0${it % 9}Z") }
        var asked = 0
        assertEquals(End.Stopped, run { asked++ == 42 })
        assertEquals(42, ledger.stored.size)
        assertEquals(End.Done, run())
        assertAllSafe()
        assertEquals("nothing twice", 200, unlock().list("Camera Roll/2026/08").size)
        assertEquals(emptyList<MediaItem>(), CameraRoll.pending(phone.items, ledger))
    }

    @Test
    fun `a video that was still being recorded is not forgotten`() {
        phone.add("photo.jpg", at = "2026-08-15T12:00:38Z")
        assertEquals(End.Done, run())
        // It has been in the index since the recording began, and nobody could see it until it ended.
        phone.add("video.mp4", at = "2026-08-15T12:00:32Z")
        assertEquals(End.Done, run())
        assertAllSafe()
    }

    @Test
    fun `the newest come first and the month decides the folder`() {
        phone.add("old.jpg", at = "2025-12-31T23:59:59Z")
        phone.add("new.jpg", at = "2026-08-15T12:00:00Z")
        phone.add("middle.jpg", at = "2026-01-01T00:00:00Z")
        assertEquals("new.jpg middle.jpg old.jpg", CameraRoll.pending(phone.items, ledger).joinToString(" ") { it.name })
        run()
        assertEquals("new.jpg middle.jpg old.jpg", "${stored()} ${stored("Camera Roll/2026/01")} ${stored("Camera Roll/2025/12")}")
    }

    @Test
    fun `a lock ends the run and marks nothing`() {
        repeat(20) { phone.add("IMG_%02d.jpg".format(it)) }
        // Between two photos, and in the middle of one.
        for (reads in listOf(7, 12)) {
            var count = 0
            phone.onRead = { if (++count == reads) vault!!.lock() }
            assertEquals(End.Locked, run())
            assertEquals("no failure is noted", emptyMap<String, FailedItem>(), ledger.failed())
            phone.onRead = {}
            val vault = unlock()
            assertEquals("what is noted is what is there", ledger.stored.size, vault.list("Camera Roll/2026/08").size)
            assertTrue("some, not all", ledger.stored.size in 1..19)
        }
        vault = null
        assertEquals("locked from the start", End.Locked, run())
        unlock()
        assertEquals(End.Done, run())
        assertAllSafe()
    }

    @Test
    fun `a broken file neither stops the others nor is given up`() {
        val broken = phone.add("broken.jpg", at = "2026-08-20T00:00:00Z")
        val secret = phone.add("hidden.jpg", at = "2026-08-19T00:00:00Z")
        repeat(5) { phone.add("IMG_$it.jpg") }
        phone.broken[broken.key] = IOException("EIO")
        phone.broken[secret.key] = SecurityException("no")
        assertEquals(End.Done, run())
        assertEquals(5, ledger.stored.size)
        assertEquals(mapOf(broken.key to FailedItem("It could not be read.", 1), secret.key to FailedItem("Obscura may not read it.", 1)), ledger.failed())

        phone.add("IMG_9.jpg", at = "2026-01-01T00:00:00Z")
        assertEquals("it waits behind the others", "IMG_9.jpg broken.jpg hidden.jpg", CameraRoll.pending(phone.items, ledger).joinToString(" ") { it.name })
        run()
        assertEquals(2, ledger.failed().getValue(broken.key).tries)
        phone.broken.clear()
        assertEquals(End.Done, run())
        assertEquals(emptyMap<String, FailedItem>(), ledger.failed())
        assertAllSafe()
    }

    @Test
    fun `a name that cannot be stored is a problem of that photo alone`() {
        phone.add("${"長".repeat(80)}.jpg", at = "2026-08-20T00:00:00Z")
        phone.add("short.jpg")
        assertEquals(End.Done, run())
        assertEquals("short.jpg", stored())
        assertTrue("too long" in ledger.failed().values.single().reason)
    }

    @Test
    fun `a file that is still growing is tried again later`() {
        val item = phone.add("growing.mp4")
        val photo = phone.photos.getValue(item.key)
        val growing = object : MediaSource by phone {
            override fun open(item: MediaItem) = OpenMedia(photo.content.size - 100L, ByteArrayInputStream(photo.content))
        }
        assertEquals(End.Done, CameraRoll.run(phone.items, growing, ledger, { vault }, { false }, zone = ZoneOffset.UTC))
        assertTrue("changed while it was being read" in ledger.failed().getValue(item.key).reason)
        assertEquals(End.Done, run())
        assertAllSafe()
    }

    @Test
    fun `two photos of one name are both kept, and one photo in two albums is one`() {
        phone.add("IMG_0001.jpg", "from the camera")
        phone.add("IMG_0001.jpg", "from WhatsApp")
        phone.add("IMG_0001.jpg", "from the camera")
        phone.add("IMG_0001.jpg", "from Signal")
        phone.add("IMG_0001.jpg", "from WhatsApp")
        assertEquals(End.Done, run())
        assertAllSafe()
        assertEquals("IMG_0001 (2).jpg | IMG_0001 (3).jpg | IMG_0001.jpg", stored())
        assertEquals(5, ledger.stored.size)
    }

    @Test
    fun `stopped between storing a photo and noting it down, it is not stored twice`() {
        repeat(3) { phone.add("IMG_$it.jpg") }
        class Killed : Error()
        ledger.before = { throw Killed() }
        failsWith<Killed>("the first photo") { run() }
        ledger.before = {}
        assertEquals("IMG_0.jpg", stored())
        // A new process knows nothing of the last one, and the same must hold for a new phone with the old folder.
        assertEquals(End.Done, run())
        assertEquals("IMG_0.jpg | IMG_1.jpg | IMG_2.jpg", stored())
        assertEquals(3, ledger.stored.size)
    }

    @Test
    fun `a damaged copy does not count as one`() {
        val item = phone.add("IMG_1.jpg")
        run()
        val stored = objectOf(backend, vault!!, "Camera Roll/2026/08", "IMG_1.jpg")
        backend.put(stored, backend.get(stored).also { it[it.size - 1] = (it.last().toInt() xor 1).toByte() })
        ledger.stored.clear()
        assertEquals(End.Done, run())
        assertEquals(String(phone.content(item, true)), unlock().text("Camera Roll/2026/08/IMG_1 (2).jpg"))
    }

    @Test
    fun `coming from version 0_5`() {
        // It stored photos without their location, kept one of two with the same name, and lost some.
        phone.keepsLocations = false
        repeat(6) { phone.add("IMG_$it.jpg", location = it < 3) }
        val before = phone.items
        run()
        vault!!.deletePermanently("Camera Roll/2026/08/IMG_4.jpg")
        ledger.stored.clear()
        phone.add("IMG_0.jpg", "from WhatsApp")

        assertEquals(End.Done, run())
        assertEquals("the lost one and the other one are added, the rest is recognized",
            "IMG_0 (2).jpg | IMG_0.jpg | IMG_1.jpg | IMG_2.jpg | IMG_3.jpg | IMG_4.jpg | IMG_5.jpg", stored())
        assertTrue("without leave to see places nobody can tell which ones lack theirs", ledger.stored.values.none { it })

        // Leave is given, and they are backed up again: added, never replaced, and only where there is a place.
        phone.keepsLocations = true
        ledger.repeats += ledger.stored.keys
        // Two were taken out of the vault since. The one without a place does not come back, the other one does with it.
        vault!!.deletePermanently("Camera Roll/2026/08/IMG_3.jpg")
        vault!!.moveFile("Camera Roll/2026/08/IMG_2.jpg", "Best of/IMG_2.jpg")
        assertEquals(7, CameraRoll.pending(phone.items, ledger).size)
        assertEquals(End.Done, run())
        val names = unlock().list("Camera Roll/2026/08").map { it.name }
        for (item in before.take(3)) {
            val copies = names.filter { it.startsWith(item.name.removeSuffix(".jpg")) }.map { vault!!.text("Camera Roll/2026/08/$it") }
            assertTrue("${item.name} with its place", String(phone.content(item, true)) in copies)
            assertEquals("${item.name} without it", item.name != "IMG_2.jpg", String(phone.content(item, false)) in copies)
        }
        assertEquals("three more, and two less", 8, names.size)
        assertFalse("IMG_3.jpg" in names)
        assertTrue("nothing is left to repeat", ledger.repeats.isEmpty() && ledger.stored.values.all { it })
    }

    @Test
    fun `coming from version 0_5 with leave to see places from the start`() {
        phone.keepsLocations = false
        val place = phone.add("IMG_0.jpg", location = true)
        phone.add("IMG_1.jpg")
        run()
        ledger.stored.clear()
        phone.keepsLocations = true
        assertEquals(End.Done, run())
        assertAllSafe()
        assertEquals("the one that lacked its place got a complete copy", "IMG_0 (2).jpg | IMG_0.jpg | IMG_1.jpg", stored())
        assertEquals(String(phone.content(place, true)), unlock().text("Camera Roll/2026/08/IMG_0 (2).jpg"))
    }

    @Test
    fun `a place in the middle of a long video is not overlooked`() {
        phone.keepsLocations = false
        // Longer than what is compared at both ends, with the place between them.
        val item = phone.add("VID_1.mp4", "v".repeat(2_000_000), location = true)
        phone.placeAt = 1_000_000
        run()
        phone.keepsLocations = true
        ledger.repeats += item.key
        assertEquals(End.Done, run())
        assertAllSafe()
        assertEquals("VID_1 (2).mp4 | VID_1.mp4", stored())
    }

    @Test
    fun `without leave to see locations the photo is kept as it is shown`() {
        phone.keepsLocations = false
        val item = phone.add("IMG_1.jpg", location = true)
        assertEquals(End.Done, run())
        assertAllSafe(withLocation = false)
        assertEquals(mapOf(item.key to false), ledger.stored.toMap())
        // Asked to repeat it, and still without leave: nothing changes, and it does not wait forever.
        ledger.repeats += item.key
        assertEquals(End.Done, run())
        assertEquals("IMG_1.jpg", stored())
        assertEquals(emptyList<MediaItem>(), CameraRoll.pending(phone.items, ledger))
        // Not even when it was taken out of the vault meanwhile. Another copy without its place helps nobody.
        ledger.repeats += item.key
        vault!!.moveFile("Camera Roll/2026/08/IMG_1.jpg", "Best of/IMG_1.jpg")
        assertEquals(End.Done, run())
        assertEquals("", stored())
        assertEquals(emptyList<MediaItem>(), CameraRoll.pending(phone.items, ledger))
    }

    @Test
    fun `another photo of the same name with the same beginning and end is not taken for this one`() {
        val end = "e".repeat(300_000)
        vault!!.write("Camera Roll/2026/08/IMG_1.jpg", end + "x".repeat(50_000) + end)
        val item = phone.add("IMG_1.jpg", end + "x".repeat(90_000) + end)
        assertEquals(End.Done, run())
        assertEquals("IMG_1 (2).jpg | IMG_1.jpg", stored())
        assertEquals(String(phone.content(item, true)), vault!!.text("Camera Roll/2026/08/IMG_1 (2).jpg"))
    }

    @Test
    fun `trouble with the vault's storage ends the run and blames no photo`() {
        repeat(3) { phone.add("IMG_$it.jpg") }
        backend.before = { operation, path -> if (operation == "put" && path.endsWith(".obs")) throw IOException("No space left on device") }
        assertTrue((run() as End.Storage).problem is IOException)
        backend.before = { _, _ -> throw StorageGoneException("Vault") }
        assertTrue((run() as End.Storage).problem is StorageGoneException)
        // Google has ended the permission. The person has to know that, and not that three photos are bad.
        backend.before = { _, _ -> throw SignInRequiredException() }
        assertTrue((run() as End.Storage).problem is SignInRequiredException)
        backend.before = null
        assertEquals(emptyMap<String, FailedItem>(), ledger.failed())
        assertEquals(0, ledger.stored.size)
        assertEquals(End.Done, run())
        assertAllSafe()
    }

    @Test
    fun `progress is told before each photo and at the end`() {
        repeat(3) { phone.add("IMG_$it.jpg") }
        val seen = mutableListOf<String>()
        CameraRoll.run(phone.items, phone, ledger, { vault }, { false }, { done, total -> seen += "$done/$total" }, ZoneOffset.UTC)
        assertEquals("0/3 1/3 2/3 3/3", seen.joinToString(" "))
    }
}
