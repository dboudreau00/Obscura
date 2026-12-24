package dev.obscura.crypto

import java.time.Instant
import java.time.YearMonth
import java.time.ZoneId

/** What a file is by its name. Its content says more, but reading it for every line of a list costs too much. */
enum class Medium {
    PHOTO, VIDEO, OTHER;

    companion object {
        private val PHOTOS = setOf("jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "heic", "heif")
        private val VIDEOS = setOf("mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "3g2", "mts", "m2ts", "mpg", "mpeg", "wmv", "flv", "ogv")

        fun of(name: String): Medium = when (name.substringAfterLast('.').lowercase()) {
            in PHOTOS -> PHOTO
            in VIDEOS -> VIDEO
            else -> OTHER
        }
    }
}

/**
 * The whole vault by name, for whatever has to look at all of it: the latest photos, the page of photos by month, and how
 * many files are in a folder.
 *
 * It shows one moment. After a change it is read again, behind what is on the screen, and nobody waits for that.
 *
 * @param T What the app calls a file in a list.
 */
class VaultIndex<T> private constructor(private val files: List<File<T>>) {
    private class File<T>(val path: String, val modified: Long?, val shown: T) {
        val medium = Medium.of(path)
    }

    /** The photos and videos of one month, newest first. [month] is null when no date is known. */
    class Month<T>(val month: YearMonth?, val files: List<T>)

    /** Every photo, by the time it was stored, which is the only one a vault keeps. Newest first. */
    val photos: List<T> = files.filter { it.medium == Medium.PHOTO }.map { it.shown }

    /** Photos and videos by month, the newest month first. */
    val months: List<Month<T>> = files.filter { it.medium != Medium.OTHER }
        .groupBy { monthOf(it.path, it.modified) }
        .entries.sortedWith(compareByDescending(nullsFirst<YearMonth>()) { it.key })
        .map { (month, files) -> Month(month, files.map { it.shown }) }

    private val counts = HashMap<String, Int>().apply {
        for (file in files) {
            var folder = file.path
            while ('/' in folder) {
                folder = folder.substringBeforeLast('/')
                merge(folder, 1, Int::plus)
            }
        }
    }

    /** How many files are in a folder, with everything further down. */
    fun countIn(folder: String): Int = counts[folder] ?: 0

    /** The same without some files and folders, for the moment after they were deleted. */
    fun without(paths: Collection<String>): VaultIndex<T> =
        VaultIndex(files.filter { file -> paths.none { file.path == it || file.path.startsWith("$it/") } })

    companion object {
        /** Walk through [vault]. [next] is called at each folder and can end it with an exception. */
        fun <T> read(vault: ObscuraVault, next: () -> Unit = {}, show: (ObscuraVault.Entry, path: String) -> T): VaultIndex<T> {
            val files = mutableListOf<File<T>>()
            fun walk(folder: String) {
                next()
                val entries = try {
                    vault.listDetailed(folder).entries
                } catch (error: ObscuraException) {
                    // Damaged, or deleted on another device a moment ago. That does not take the photos of the other
                    // folders away, and opening this one says what is wrong with it.
                    if (folder.isEmpty() || (error !is IntegrityException && error !is NotFoundException)) throw error
                    return
                }
                for (entry in entries) {
                    if (folder.isEmpty() && entry.name == ObscuraVault.INTERNAL_FOLDER) continue
                    val path = if (folder.isEmpty()) entry.name else "$folder/${entry.name}"
                    if (entry.isDirectory) walk(path) else files += File(path, entry.modified, show(entry, path))
                }
            }
            walk("")
            files.sortWith(compareByDescending(nullsFirst<Long>()) { file: File<T> -> file.modified }.thenByDescending { it.path })
            return VaultIndex(files)
        }

        private val YEAR_AND_MONTH = Regex("(?:^|/)((?:19|20)\\d\\d)/(0[1-9]|1[0-2])$")

        /**
         * The month a photo belongs to.
         *
         * The backup and an import put photos into a folder for the year and one for the month in which they were taken,
         * and that is what someone looks for. A library of ten years that came in today would otherwise be one month.
         */
        private fun monthOf(path: String, modified: Long?): YearMonth? =
            YEAR_AND_MONTH.find(path.substringBeforeLast('/', ""))?.let { YearMonth.of(it.groupValues[1].toInt(), it.groupValues[2].toInt()) }
                ?: modified?.let { YearMonth.from(Instant.ofEpochMilli(it).atZone(ZoneId.systemDefault())) }
    }
}
