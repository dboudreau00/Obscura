package dev.obscura.app.media

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.graphics.Paint
import android.graphics.Rect
import android.os.Build
import androidx.annotation.RequiresApi
import androidx.core.graphics.createBitmap
import dev.obscura.crypto.IntegrityException
import dev.obscura.crypto.NotFoundException
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.PictureHead
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.delay
import kotlinx.coroutines.ensureActive
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import java.io.IOException
import java.lang.ref.WeakReference
import java.nio.ByteBuffer
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Small pictures of the photos in the open vault.
 *
 * Made on this phone from the decrypted file and kept in memory only, for as long as the vault is open. Two at a time, in
 * the order in which they were asked for, and what has left the screen before its turn is never begun. Where there is
 * nothing to show the answer is null and stays that way: it is no error, and trying again would only cost time.
 *
 * Everything else comes first. When memory is short they wait for a backup to end, and without one they do without.
 */
class Thumbnails(
    private val vault: ObscuraVault,
    private val isBackupRunning: () -> Boolean = { false },
    /** How many bytes of finished pictures are kept. The ones not wanted for longest go first. */
    private val maxKept: Long = 64L * 1024 * 1024,
    private val room: () -> Long = { Runtime.getRuntime().run { maxMemory() - totalMemory() + freeMemory() } },
) {
    private data class Key(val path: String, val size: Long?, val modified: Long?, val width: Int, val height: Int) {
        val file get() = Triple(path, size, modified)
    }

    /** This file has no picture to show, now or later. */
    private class Hopeless(cause: Exception? = null) : Exception(cause)

    private val gate = Any()

    /** The one that was not wanted for longest comes first. */
    private val kept = LinkedHashMap<Key, Bitmap>(16, 0.75f, true)
    private var bytesKept = 0L

    /** Files that do not get one. */
    private val without = HashSet<Triple<String, Long?, Long?>>()

    /** Every one that something still holds on to, also when it is not kept any more but still on the screen. */
    private val made = ArrayList<WeakReference<Bitmap>>()
    private var isClosed = false

    private val turns = Semaphore(2)
    private var pixelsInWork = 0L

    /** For the tests: how many are kept, their bytes, and how many files were read. */
    internal val statistics get() = synchronized(gate) { Triple(kept.size, bytesKept, filesRead) }
    private var filesRead = 0

    /** The picture of a file, cut to the shape of its place around its middle, or null when there is none to be had. */
    suspend fun make(path: String, size: Long?, modified: Long?, width: Int, height: Int): Bitmap? {
        val key = Key(path, size, modified, width, height)
        settled(key)?.let { return it.bitmap }
        return turns.withPermit {
            // Another tile may have asked for the same one a moment earlier.
            settled(key)?.let { return it.bitmap }
            try {
                withContext(Dispatchers.IO) { keep(key, draw(key)) }
            } catch (error: CancellationException) {
                throw error
            } catch (error: Exception) {
                // A tile without a picture says as much. What is wrong with the storage is said by whoever uses the vault
                // next, and then this file may still have one.
                if (error is Hopeless || error is IntegrityException || error is NotFoundException) synchronized(gate) { without += key.file }
                null
            } catch (_: OutOfMemoryError) {
                null
            }
        }
    }

    private class Settled(val bitmap: Bitmap?)

    private fun settled(key: Key): Settled? = synchronized(gate) {
        if (isClosed || key.file in without || (key.size ?: 0) > MAX_BYTES) Settled(null) else kept[key]?.let(::Settled)
    }

    private fun keep(key: Key, bitmap: Bitmap): Bitmap? = synchronized(gate) {
        made.removeAll { it.get() == null }
        made += WeakReference(bitmap)
        if (isClosed) {
            bitmap.eraseColor(Color.TRANSPARENT)
            return null
        }
        kept[key] = bitmap
        bytesKept += bitmap.allocationByteCount
        val oldest = kept.entries.iterator()
        while (bytesKept > maxKept && oldest.hasNext()) {
            bytesKept -= oldest.next().value.allocationByteCount
            oldest.remove()
        }
        bitmap
    }

    /**
     * Drop everything. The pixels are overwritten and not only let go: Android takes a picture out of memory when it finds
     * the time, and one that is on the screen at this moment would stay until then.
     */
    fun close() = synchronized(gate) {
        isClosed = true
        made.forEach { it.get()?.eraseColor(Color.TRANSPARENT) }
        made.clear()
        kept.clear()
        without.clear()
        bytesKept = 0
    }

    // ── making one ───────────────────────────────────────────────────────────

    private suspend fun draw(key: Key): Bitmap {
        val file = vault.openFile(key.path)
        if (file.size > MAX_BYTES) throw Hopeless()
        synchronized(gate) { filesRead++ }
        waitForMemory(file.size)
        val bytes = ByteArray(file.size.toInt())
        try {
            // Its first bytes say whether the rest is of any use.
            var head: PictureHead? = null
            val source = file.stream()
            var length = 0
            while (length < bytes.size) {
                currentCoroutineContext().ensureActive()
                val read = source.read(bytes, length, min(PIECE, bytes.size - length))
                if (read < 0) break
                length += read
                if (head != null) continue
                when (val answer = PictureHead.read(bytes, length)) {
                    is PictureHead.Answer.Known -> head = answer.head
                    PictureHead.Answer.More -> Unit
                    PictureHead.Answer.None -> throw Hopeless()
                }
                if ((head?.pixels ?: 0) > MAX_PIXELS) throw Hopeless()
            }
            return decode(bytes, head ?: throw Hopeless(), key)
        } finally {
            // It was never meant to be readable for longer than this takes.
            bytes.fill(0)
        }
    }

    /**
     * Wait until there is room on the heap for a file, next to what everything else needs. A backup must not fail for the
     * sake of a small picture.
     */
    private suspend fun waitForMemory(bytes: Long) {
        fun isEnough(reserve: Long) = room() >= bytes + reserve
        if (isEnough(RESERVE)) return
        // What nobody uses any more counts as used until it is cleared away.
        System.gc()
        while (!isEnough(RESERVE)) {
            if (!isBackupRunning()) if (isEnough(RESERVE / 4)) return else throw IOException("no room")
            delay(250)
        }
    }

    /** Two at a time are fine as long as both are small. A large one waits until it has the room for itself. */
    private suspend fun decode(bytes: ByteArray, head: PictureHead, key: Key): Bitmap {
        while (!synchronized(gate) { (pixelsInWork == 0L || pixelsInWork + head.pixels <= MAX_PIXELS).also { if (it) pixelsInWork += head.pixels } }) delay(20)
        try {
            currentCoroutineContext().ensureActive()
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) try {
                return decode(bytes, key.width, key.height)
            } catch (error: IOException) {
                // A picture that is damaged has none. Anything else is about the size that was asked for.
                if (error is ImageDecoder.DecodeException) throw error
            }
            return decodeByHand(bytes, head.orientation, key.width, key.height)
        } catch (error: IOException) {
            throw Hopeless(error)
        } finally {
            synchronized(gate) { pixelsInWork -= head.pixels }
        }
    }

    companion object {
        /** Files above this are not read for the sake of a small picture. */
        const val MAX_BYTES = 40L * 1024 * 1024

        /** More pixels than this are not decoded, neither in one picture nor in two at the same time. */
        const val MAX_PIXELS = 100_000_000L

        /** What stays free on the heap for everything else. */
        private const val RESERVE = 48L * 1024 * 1024
        private const val PIECE = 256 * 1024

        /** How large a picture of [width] by [height] is made to fill its place, and which part of that is seen. Never larger than it is. */
        private fun fit(width: Int, height: Int, placeWidth: Int, placeHeight: Int): Pair<Rect, Rect> {
            val scale = min(1.0, max(placeWidth.toDouble() / width, placeHeight.toDouble() / height))
            val whole = Rect(0, 0, max(1, ceil(width * scale).toInt()), max(1, ceil(height * scale).toInt()))
            val seen = Rect(0, 0, min(whole.width(), placeWidth), min(whole.height(), placeHeight))
            seen.offset((whole.width() - seen.width()) / 2, (whole.height() - seen.height()) / 2)
            return whole to seen
        }

        /** Straight to the size it is wanted in, and turned the way the camera says. Not into the memory of the graphics chip, where it could not be overwritten. */
        @RequiresApi(Build.VERSION_CODES.Q)
        internal fun decode(bytes: ByteArray, width: Int, height: Int): Bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
            decoder.allocator = ImageDecoder.ALLOCATOR_SOFTWARE
            decoder.isMutableRequired = true
            val (whole, seen) = fit(info.size.width, info.size.height, width, height)
            decoder.setTargetSize(whole.width(), whole.height())
            decoder.crop = seen
        }

        /**
         * The same with the older decoder, which makes a picture smaller only by halves and leaves the rest to others.
         * Android 8 has no other one, and the one of Android 9 refuses most sizes that are no half of the picture's.
         */
        internal fun decodeByHand(bytes: ByteArray, orientation: Int, width: Int, height: Int): Bitmap {
            fun turned(width: Int, height: Int) = if (orientation >= 5) height to width else width to height
            val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
            if (options.outWidth <= 0 || options.outHeight <= 0) throw IOException("not a picture")
            val (shownWidth, shownHeight) = turned(options.outWidth, options.outHeight)
            val (whole, seen) = fit(shownWidth, shownHeight, width, height)
            options.inJustDecodeBounds = false
            options.inSampleSize = Integer.highestOneBit(max(1, shownWidth / whole.width()))
            val stored = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: throw IOException("not a picture")
            val turn = Pictures.turn(orientation, stored.width, stored.height)
            val (turnedWidth, turnedHeight) = turned(stored.width, stored.height)
            turn.postScale(whole.width().toFloat() / turnedWidth, whole.height().toFloat() / turnedHeight)
            turn.postTranslate(-seen.left.toFloat(), -seen.top.toFloat())
            val small = createBitmap(seen.width(), seen.height())
            Canvas(small).drawBitmap(stored, turn, Paint(Paint.FILTER_BITMAP_FLAG))
            stored.recycle()
            return small
        }
    }
}
