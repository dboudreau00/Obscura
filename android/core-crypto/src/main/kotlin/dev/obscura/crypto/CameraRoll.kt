package dev.obscura.crypto

import java.io.Closeable
import java.io.IOException
import java.io.InputStream
import java.time.Instant
import java.time.ZoneId

/**
 * A photo or a video as the phone's media index lists it.
 *
 * [key] names this one row for good. An id alone does not: when the index is built anew, the numbers start over and an
 * old one belongs to another photo.
 */
data class MediaItem(val key: String, val name: String, val addedSeconds: Long)

/** An item, open for reading. [size] is what the file holds now, not what the index says. */
class OpenMedia(val size: Long, val stream: InputStream) : Closeable by stream

/** The phone's photos. The app implements it with the media index. */
interface MediaSource {
    /**
     * Whether the system hands out photos with the place they were taken in them. It is one or the other for all of
     * them: an app that may see the places cannot ask for a photo without.
     */
    val keepsLocations: Boolean

    fun open(item: MediaItem): OpenMedia

    /** Whether a place is known to be in it. Only asked while [keepsLocations] is true, and never the only evidence. */
    fun hasLocation(item: MediaItem): Boolean
}

/** Why an item could not be stored, and how often that was tried. */
data class FailedItem(val reason: String, val tries: Int)

/**
 * What is known about the items of one vault.
 *
 * A set of items and not a point in time. With a point in time, whatever shares a second with the last stored photo, or
 * turns up late with an earlier date, such as a video that was still being recorded, is never looked at again.
 */
interface BackupLedger {
    /** Keys of the items that are in the vault. */
    fun stored(): Set<String>

    /** Of those, the ones to store once more, because their location is missing from the first copy. */
    fun toRepeat(): Set<String>

    fun failed(): Map<String, FailedItem>

    /** Called only once the item is in the vault. Clears a failure and a repeat. */
    fun recordStored(key: String, withLocation: Boolean)

    fun recordFailure(key: String, reason: String)
}

/** The rules of the camera-roll backup. Nothing in here is Android, so that all of it is tested without a phone. */
object CameraRoll {
    const val FOLDER = "Camera Roll"

    /** Enough of both ends to tell two files of the same name and size apart, without reading all of a video. */
    private const val SAMPLE = 256 * 1024

    /** How a run ended. Only after [Done] has everything been looked at. */
    sealed interface End {
        data object Done : End

        /** The vault was locked. Nothing that was not finished is marked in any way. */
        data object Locked : End
        data object Stopped : End

        /** The vault cannot be written to: a full disk, a folder that has gone. Trying the other items would not help. */
        data class Storage(val problem: Exception) : End
    }

    /** The vault folder of an item: by the month in which it came onto the phone. */
    fun folderOf(item: MediaItem, zone: ZoneId): String {
        val date = Instant.ofEpochSecond(item.addedSeconds).atZone(zone).toLocalDate()
        return "$FOLDER/${date.year}/${date.monthValue.toString().padStart(2, '0')}"
    }

    /**
     * What is still to be stored: the newest first, because that is what someone would miss first, and what failed
     * before after everything else, so that one broken file never keeps the others waiting. It stays in the list for as
     * long as it is on the phone.
     */
    fun pending(items: List<MediaItem>, ledger: BackupLedger): List<MediaItem> {
        val done = ledger.stored() - ledger.toRepeat()
        val failed = ledger.failed()
        return items.filter { it.key !in done }
            .sortedWith(compareBy<MediaItem> { failed[it.key]?.tries ?: 0 }.thenByDescending { it.addedSeconds }.thenBy { it.key })
    }

    /**
     * Store everything that is pending.
     *
     * [vault] is asked again for each item, so that a lock ends the run and not merely each item after it.
     */
    fun run(
        items: List<MediaItem>,
        source: MediaSource,
        ledger: BackupLedger,
        vault: () -> ObscuraVault?,
        isStopped: () -> Boolean,
        onProgress: (done: Int, total: Int) -> Unit = { _, _ -> },
        zone: ZoneId = ZoneId.systemDefault(),
    ): End {
        val todo = pending(items, ledger)
        val repeats = ledger.toRepeat()
        val folders = HashMap<String, MutableMap<String, Long?>>()
        for ((index, item) in todo.withIndex()) {
            if (isStopped()) return End.Stopped
            onProgress(index, todo.size)
            val open = vault() ?: return End.Locked
            try {
                val names = folders.getOrPut(folderOf(item, zone)) { namesIn(open, folderOf(item, zone)) }
                store(item, item.key in repeats, open, names, source, ledger, zone)
            } catch (_: VaultLockedException) {
                return End.Locked
            } catch (error: MediaException) {
                ledger.recordFailure(item.key, error.message!!)
            } catch (error: IOException) {
                return End.Storage(error)
            } catch (error: StorageException) {
                return End.Storage(error)
            } catch (error: Exception) {
                if (!Trash.isFileProblem(error)) return End.Storage(error)
                ledger.recordFailure(item.key, error.message ?: "It could not be stored.")
            }
        }
        onProgress(todo.size, todo.size)
        return End.Done
    }

    private fun namesIn(vault: ObscuraVault, folder: String): MutableMap<String, Long?> = try {
        vault.list(folder).filter { !it.isDirectory }.associateTo(HashMap()) { it.name to it.size }
    } catch (_: NotFoundException) {
        HashMap()
    }

    private fun store(
        item: MediaItem, repeat: Boolean, vault: ObscuraVault, names: MutableMap<String, Long?>, source: MediaSource,
        ledger: BackupLedger, zone: ZoneId,
    ) {
        val folder = folderOf(item, zone)
        val withLocation = source.keepsLocations

        // In the vault already, when the app was stopped between storing an item and noting it down, was installed
        // anew, or kept no list at all, like version 0.5. When it is stored once more for its location, that can be
        // the only difference and lie anywhere in the file, so then all of it is compared.
        val variants = names.filterKeys { isVariant(it, item.name) }
        val size = if (variants.isEmpty()) -1 else opened(item, source) { it.size }
        val alike = variants.filterValues { it == size }.keys
        val isThere = alike.any { isSame(vault, "$folder/$it", item, source, all = repeat) }
        // One that is alike and not the same is the copy without the place. If there is none, someone took it out of the
        // vault, and it stays out unless the photo is known to have a place.
        val isNothingMissing = repeat && (!withLocation || alike.isEmpty() && !reading { source.hasLocation(item) })
        if (isThere || isNothingMissing) {
            ledger.recordStored(item.key, withLocation)
            return
        }

        val path = opened(item, source) { media ->
            vault.writeFile("$folder/${item.name}", media.size, Reading(media.stream), IfExists.RENAME) to media.size
        }
        names[path.first.substringAfterLast('/')] = path.second
        ledger.recordStored(item.key, withLocation)
    }

    /** Whether [name] is [wanted] or what a name clash made of it, such as `IMG_0001 (2).jpg`. */
    private fun isVariant(name: String, wanted: String): Boolean {
        if (name == wanted) return true
        val dot = wanted.lastIndexOf('.').takeIf { it > 0 } ?: wanted.length
        return name.startsWith(wanted.take(dot)) && name.endsWith(wanted.drop(dot)) &&
            Regex(""" \(\d+\)""").matches(name.substring(dot, maxOf(dot, name.length - (wanted.length - dot))))
    }

    private fun isSame(vault: ObscuraVault, path: String, item: MediaItem, source: MediaSource, all: Boolean): Boolean =
        opened(item, source) { media ->
            val file = try {
                vault.openFile(path)
            } catch (_: IntegrityException) {
                // A damaged file is no backup of this one.
                return@opened false
            }
            val stream = Reading(media.stream)
            if (all) return@opened try {
                sameContent(stream, file.stream())
            } catch (_: IntegrityException) {
                false
            }
            val head = stream.take(minOf(media.size, SAMPLE.toLong()).toInt())
            val tailAt = maxOf(head.size.toLong(), media.size - SAMPLE)
            stream.skipTo(tailAt - head.size)
            val tail = stream.take((media.size - tailAt).toInt())
            try {
                file.size == media.size && file.read(0, head.size.toLong()).contentEquals(head) &&
                    file.read(tailAt, tail.size.toLong()).contentEquals(tail)
            } catch (_: IntegrityException) {
                false
            }
        }

    private inline fun <T> opened(item: MediaItem, source: MediaSource, use: (OpenMedia) -> T): T = reading { source.open(item) }.use(use)

    /** The phone's side failed, and not the vault's. Both raise an [IOException], and they need opposite answers. */
    private class MediaException(message: String, cause: Throwable) : Exception(message, cause)

    private inline fun <T> reading(read: () -> T): T = try {
        read()
    } catch (error: IOException) {
        throw MediaException("It could not be read.", error)
    } catch (error: SecurityException) {
        throw MediaException("Obscura may not read it.", error)
    } catch (error: IllegalStateException) {
        throw MediaException("It could not be read.", error)
    }

    private class Reading(private val source: InputStream) : InputStream() {
        override fun read(): Int = reading { source.read() }
        override fun read(into: ByteArray, off: Int, len: Int): Int = reading { source.read(into, off, len) }
        override fun skip(n: Long): Long = reading { source.skip(n) }

        fun take(length: Int): ByteArray {
            val out = ByteArray(length)
            if (readFully(out, length) < length) throw SourceChangedException()
            return out
        }

        fun skipTo(distance: Long) {
            var left = distance
            while (left > 0) {
                val skipped = skip(left)
                // Skipping may refuse at any time without saying why. Reading tells whether the end is here.
                if (skipped > 0) left -= skipped else if (read() < 0) throw SourceChangedException() else left--
            }
        }
    }
}
