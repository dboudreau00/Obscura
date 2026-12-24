package dev.obscura.app

import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Build
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.obscura.app.media.Pictures
import dev.obscura.app.media.Thumbnails
import dev.obscura.crypto.FileSystemBackend
import dev.obscura.crypto.IfExists
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.PictureHead
import dev.obscura.crypto.StorageBackend
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.SequenceInputStream
import java.nio.ByteBuffer
import java.util.Collections
import java.util.zip.CRC32
import java.util.zip.DeflaterOutputStream

/** Small pictures, with the decoders this phone really has. Needs no vault in the app and touches none. */
@RunWith(AndroidJUnit4::class)
class ThumbnailsTest {
    private class Counting(private val inner: StorageBackend) : StorageBackend by inner {
        @Volatile
        var delay = 0L
        override fun get(path: String, range: LongRange?): ByteArray {
            if (delay > 0) Thread.sleep(delay)
            return inner.get(path, range)
        }
    }

    private val folder = File(InstrumentationRegistry.getInstrumentation().targetContext.cacheDir, "thumbnails-test")
    private val backend = Counting(FileSystemBackend(folder, create = true))
    private val vault = ObscuraVault.create(backend, "a long password", ObscuraVault.Argon2Profile(1024, 1, 1)).vault
    private val thumbnails = Thumbnails(vault)

    /** With the size that is there now, because another one means another file to them. */
    private suspend fun Thumbnails.of(path: String, side: Int = 64): Bitmap? = make(path, vault.openFile(path).size, 0, side, side)

    @After
    fun cleanUp() {
        folder.deleteRecursively()
    }

    // ── pictures to test with ────────────────────────────────────────────────

    /** Four fields: red and green over blue and white. Whoever turns or mirrors it wrongly shows another order. */
    private fun fields(width: Int, height: Int): Bitmap = Bitmap.createBitmap(width, height, Bitmap.Config.ARGB_8888).also { bitmap ->
        val canvas = Canvas(bitmap)
        for ((index, color) in listOf(Color.RED, Color.GREEN, Color.BLUE, Color.WHITE).withIndex()) {
            val (left, top) = index % 2 * width / 2f to index / 2 * height / 2f
            canvas.drawRect(left, top, left + width / 2f, top + height / 2f, Paint().apply { this.color = color })
        }
    }

    private fun Bitmap.encoded(format: Bitmap.CompressFormat) = ByteArrayOutputStream().also { compress(format, 95, it) }.toByteArray()

    /** A photo as a camera writes it: the sensor's rows, and a note about how it was held. */
    private fun jpeg(width: Int, height: Int, orientation: Int = 1): ByteArray {
        val plain = fields(width, height).encoded(Bitmap.CompressFormat.JPEG)
        val exif = ByteBuffer.allocate(36).putShort(0xFFE1.toShort()).putShort(34).put("Exif\u0000\u0000MM".toByteArray()).putShort(42).putInt(8)
            .putShort(1).putShort(0x0112).putShort(3).putInt(1).putShort(orientation.toShort()).putShort(0).putInt(0).array()
        return plain.copyOf(2) + exif + plain.copyOfRange(2, plain.size)
    }

    /** A valid picture without anything on it, one bit for a pixel, which makes it small however large it is. */
    private fun blank(width: Int, height: Int): ByteArray {
        fun part(name: String, content: ByteArray): ByteArray {
            val body = name.toByteArray() + content
            return ByteBuffer.allocate(body.size + 8).putInt(content.size).put(body).putInt(CRC32().apply { update(body) }.value.toInt()).array()
        }
        val packed = ByteArrayOutputStream()
        DeflaterOutputStream(packed).use { out -> ByteArray(1 + (width + 7) / 8).let { line -> repeat(height) { out.write(line) } } }
        val head = ByteBuffer.allocate(13).putInt(width).putInt(height).put(1).array()
        return byteArrayOf(0x89.toByte()) + "PNG\r\n".toByteArray() + byteArrayOf(0x1A, 0x0A) + part("IHDR", head) + part("IDAT", packed.toByteArray()) + part("IEND", ByteArray(0))
    }

    private fun Bitmap.corners(): String = listOf(1 to 1, width - 2 to 1, 1 to height - 2, width - 2 to height - 2).joinToString(" ") { (x, y) ->
        val color = getPixel(x, y)
        when (Triple(Color.red(color) > 128, Color.green(color) > 128, Color.blue(color) > 128)) {
            Triple(true, true, true) -> "white"
            Triple(true, false, false) -> "red"
            Triple(false, true, false) -> "green"
            Triple(false, false, true) -> "blue"
            else -> "?"
        }
    }

    // ── turned and cut ───────────────────────────────────────────────────────

    @Test
    fun everyWayToHoldACamera() = runBlocking {
        val expected = listOf(
            "red green blue white", "green red white blue", "white blue green red", "blue white red green",
            "red blue green white", "blue red white green", "white green blue red", "green white red blue",
        )
        for (orientation in 1..8) {
            val bytes = jpeg(400, 200, orientation)
            vault.writeFile("held $orientation.jpg", bytes)
            val small = checkNotNull(thumbnails.of("held $orientation.jpg"))
            assertEquals("held $orientation", expected[orientation - 1], small.corners())
            assertEquals("cut to its place", 64 to 64, small.width to small.height)
            // Android 8 and 9 need the older decoder. The newer versions have it as well, so it is tried here too.
            val byHand = Thumbnails.decodeByHand(bytes, (PictureHead.read(bytes) as PictureHead.Answer.Known).head.orientation, 64, 64)
            assertEquals("held $orientation, by hand", expected[orientation - 1], byHand.corners())
            assertEquals(64 to 64, byHand.width to byHand.height)
        }
    }

    /** Some versions of the system's decoder refuse one size or another. Whatever is asked for, there is a picture. */
    @Test
    fun anySizeCanBeAskedFor() = runBlocking {
        vault.writeFile("a.jpg", jpeg(1000, 700, 6))
        vault.writeFile("b.png", fields(700, 500).encoded(Bitmap.CompressFormat.PNG))
        for (side in listOf(33, 64, 71, 100, 118, 151, 200, 233, 310, 420)) {
            assertEquals("a photo at $side", "blue red white green", checkNotNull(thumbnails.of("a.jpg", side)) { "none at $side" }.corners())
            assertEquals("a picture at $side", "red green blue white", checkNotNull(thumbnails.of("b.png", side)) { "none at $side" }.corners())
        }
    }

    /** The large ones as well, which are made smaller when they are longer than a phone can draw. */
    @Test
    fun aLongOneCanBeLookedAt() {
        for ((width, height) in listOf(3000 to 2000, 5000 to 1500, 9000 to 900, 13_000 to 800, 21_000 to 500)) {
            for (orientation in listOf(1, 6)) {
                vault.writeFile("long.jpg", jpeg(width, height, orientation), IfExists.REPLACE)
                val large = Pictures.load(vault, "long.jpg").copy(Bitmap.Config.ARGB_8888, false)
                assertEquals("$width x $height, held $orientation", if (orientation == 1) "red green blue white" else "blue red white green", large.corners())
                assertTrue("not longer than a phone can draw: ${large.width} x ${large.height}", maxOf(large.width, large.height) in 2000..4096)
            }
        }
    }

    @Test
    fun whatIsInTheFileCountsAndNotItsName() = runBlocking {
        vault.writeFile("small.png", fields(20, 10).encoded(Bitmap.CompressFormat.PNG))
        vault.writeFile("wrong name.png", jpeg(300, 200))
        @Suppress("DEPRECATION")
        vault.writeFile("web.webp", fields(300, 200).encoded(Bitmap.CompressFormat.WEBP))
        assertEquals("never made larger than it is", 20 to 10, thumbnails.of("small.png")!!.let { it.width to it.height })
        assertEquals("red green blue white", thumbnails.of("wrong name.png")!!.corners())
        assertEquals("red green blue white", thumbnails.of("web.webp")!!.corners())
    }

    // ── nothing to show ──────────────────────────────────────────────────────

    @Test
    fun whatIsNoPictureGetsNoneAndIsNotTriedAgain() = runBlocking {
        val claims = blank(4, 4).also { ByteBuffer.wrap(it).putInt(16, 60_000).putInt(20, 60_000) }
        val bad = mapOf(
            "text.jpg" to "this is no picture at all, only some words that somebody has given a wrong name".toByteArray(),
            "empty.jpg" to ByteArray(0),
            "claims to be large.png" to claims,
            "really is large.png" to blank(10_001, 10_000),
            "cut off.jpg" to jpeg(3000, 2000).copyOf(60),
        )
        for ((name, bytes) in bad) {
            vault.writeFile(name, bytes)
            assertNull(name, thumbnails.of(name))
            val read = thumbnails.statistics.third
            assertNull("$name, asked again", thumbnails.of(name))
            assertEquals("$name is not even read", read, thumbnails.statistics.third)
        }
        vault.writeFile("blank.png", blank(1000, 800))
        assertNotNull("a blank one of a usual size can be shown", thumbnails.of("blank.png"))

        vault.writeFile("damaged.jpg", jpeg(300, 200))
        val stored = backend.list("d/").filter { it.endsWith(".obs") }.first { path -> vault.list().first { it.name == "damaged.jpg" }.storedName.let(path::endsWith) }
        backend.put(stored, backend.get(stored, null).also { it[it.size - 20] = (it[it.size - 20].toInt() xor 1).toByte() })
        assertNull("a file that is damaged in the vault", thumbnails.of("damaged.jpg"))

        val large = jpeg(300, 200) + ByteArray(1_000_000)
        vault.writeFile("43 MB.jpg", 43L * large.size, SequenceInputStream(Collections.enumeration(List(43) { large.inputStream() })))
        val read = thumbnails.statistics.third
        assertNull(thumbnails.of("43 MB.jpg"))
        assertEquals("so large a file is not read for this", read, thumbnails.statistics.third)
    }

    // ── memory ───────────────────────────────────────────────────────────────

    @Test
    fun onlyAHandfulIsKept() = runBlocking {
        val few = Thumbnails(vault, maxKept = 3L * 64 * 64 * 4)
        for (i in 1..5) vault.writeFile("$i.jpg", jpeg(400, 300))
        val first = few.of("1.jpg")!!
        for (i in 2..5) few.of("$i.jpg")
        assertEquals(3 to 3L * 64 * 64 * 4, few.statistics.let { it.first to it.second })
        assertEquals("one that is on the screen is still whole", "red green blue white", first.corners())
        val read = few.statistics.third
        few.of("5.jpg")
        assertEquals("one that is kept is not made again", read, few.statistics.third)
        few.close()
        assertEquals("also one that was not kept any more", 0, first.getPixel(5, 5) and 0xFFFFFF)
    }

    @Test
    fun aBackupComesFirstWhenMemoryIsShort() = runBlocking {
        vault.writeFile("a.jpg", jpeg(400, 300))
        var isRunning = true
        var room = 20L * 1024 * 1024
        val careful = Thumbnails(vault, { isRunning }, room = { room })
        val waiting = async(Dispatchers.Default) { careful.of("a.jpg") }
        delay(1_500)
        assertTrue("it waits while photos are being stored", waiting.isActive)
        room = 200L * 1024 * 1024
        assertNotNull("and goes on when there is room", withTimeout(5_000) { waiting.await() })

        room = 20L * 1024 * 1024
        vault.writeFile("b.jpg", jpeg(400, 300))
        val second = async(Dispatchers.Default) { careful.of("b.jpg") }
        delay(600)
        assertTrue(second.isActive)
        isRunning = false
        assertNotNull("without a backup less will do", withTimeout(5_000) { second.await() })

        room = 1L * 1024 * 1024
        vault.writeFile("c.jpg", jpeg(400, 300))
        assertNull("with next to nothing left there is no picture", withTimeout(5_000) { careful.of("c.jpg") })
        room = 200L * 1024 * 1024
        assertNotNull("which is not held against the file", careful.of("c.jpg"))
    }

    // ── locked ───────────────────────────────────────────────────────────────

    @Test
    fun aLockDropsThemAllAlsoThoseBeingMade() = runBlocking {
        repeat(40) { vault.writeFile("$it.jpg", jpeg(1200, 900)) }
        val size = vault.openFile("0.jpg").size
        backend.delay = 20
        val asked = (0 until 40).map { async(Dispatchers.Default) { thumbnails.make("$it.jpg", size, 0, 200, 200) } }
        while (asked.none { it.isCompleted }) delay(5)
        // In this order: the key first, and the pictures before anyone is told.
        vault.lock()
        thumbnails.close()
        val before = asked.filter { it.isCompleted }.mapNotNull { it.await() }
        assertTrue("it was in the middle: ${before.size}", before.size in 1 until 40)
        assertEquals("nothing is kept", 0 to 0L, thumbnails.statistics.let { it.first to it.second })
        // Without its first byte, which some versions fill in for a photo, as it cannot be seen through.
        assertEquals("what is on the screen is empty", listOf(0), before.map { it.getPixel(it.width / 4, it.height / 4) and 0xFFFFFF }.distinct())
        val all = withTimeout(20_000) { asked.awaitAll() }.filterNotNull()
        assertEquals("and none came after it", before.size, all.size)
        assertNull(thumbnails.make("0.jpg", 1, 0, 64, 64))
    }

    @Test
    fun whatLeavesTheScreenBeforeItsTurnIsNeverBegun() = runBlocking {
        repeat(30) { vault.writeFile("$it.jpg", jpeg(400, 300)) }
        backend.delay = 40
        val asked = (0 until 30).map { async(Dispatchers.Default) { thumbnails.of("$it.jpg") } }
        delay(150)
        asked.drop(2).forEach { it.cancel(CancellationException("scrolled away")) }
        asked.take(2).awaitAll()
        delay(300)
        assertTrue("only ${thumbnails.statistics.third} were read", thumbnails.statistics.third < 12)
        backend.delay = 0
        vault.writeFile("next.jpg", jpeg(400, 300), IfExists.FAIL)
        assertNotNull("and the next one has its turn", withTimeout(5_000) { thumbnails.of("next.jpg") })
    }

    @Test
    fun theSystemsOwnDecoderIsUsedWhereThereIsOne() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) return
        val small = Thumbnails.decode(jpeg(4000, 3000, 6), 300, 300)
        assertEquals("blue red white green", small.corners())
        assertTrue("its pixels can be overwritten", small.isMutable)
        assertEquals(Bitmap.Config.ARGB_8888, small.config)
    }
}
