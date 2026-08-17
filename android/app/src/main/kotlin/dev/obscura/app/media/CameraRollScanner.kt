package dev.obscura.app.media

import android.content.ContentResolver
import android.content.Context
import android.database.ContentObserver
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.provider.MediaStore
import kotlinx.coroutines.channels.awaitClose
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.callbackFlow

/**
 * Camera-roll watcher.
 *
 * This is the highest-value feature in the product, and the research is why: deleting a photo from
 * Google Photos leaves it readable for up to ~8 months (60-day trash, then ~2 months in active
 * systems and up to 6 in backups — docs/RESEARCH.md §3.6). A photo encrypted *before* it is ever
 * uploaded has no such tail, because there was never a plaintext copy on Google's servers.
 *
 * So this path — capture → encrypt → upload ciphertext — protects the user in a way that migrating
 * an existing library fundamentally cannot.
 */
class CameraRollScanner(private val context: Context) {

    data class MediaItem(
        val id: Long,
        val uri: Uri,
        val displayName: String,
        val relativePath: String,
        val sizeBytes: Long,
        val dateAddedSeconds: Long,
        val mimeType: String,
        val isVideo: Boolean,
    )

    private val resolver: ContentResolver get() = context.contentResolver

    /**
     * Emits whenever the media store changes.
     *
     * A `ContentObserver` fires far more often than "a new photo appeared" — edits, thumbnail
     * generation, and other apps all trigger it — so consumers must treat this as a hint to rescan
     * from a watermark, never as a per-item event.
     */
    fun changes(): Flow<Unit> = callbackFlow {
        val observer = object : ContentObserver(Handler(Looper.getMainLooper())) {
            override fun onChange(selfChange: Boolean) {
                trySend(Unit)
            }
        }
        resolver.registerContentObserver(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true, observer)
        resolver.registerContentObserver(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true, observer)
        trySend(Unit) // emit once on subscribe so a cold start also scans
        awaitClose { resolver.unregisterContentObserver(observer) }
    }

    /**
     * List media added strictly after [sinceSeconds].
     *
     * Uses `DATE_ADDED` rather than `DATE_MODIFIED`: editing an old photo should not cause it to be
     * re-uploaded as if it were new.
     *
     * On Android 14+ the user may grant access to only a subset of their library
     * (`READ_MEDIA_VISUAL_USER_SELECTED`). This query simply returns whatever the grant covers —
     * partial access must degrade gracefully rather than nagging for full access.
     */
    fun mediaAddedSince(sinceSeconds: Long, includeVideo: Boolean = true): List<MediaItem> {
        val items = mutableListOf<MediaItem>()
        items += query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, sinceSeconds, isVideo = false)
        if (includeVideo) {
            items += query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, sinceSeconds, isVideo = true)
        }
        return items.sortedBy { it.dateAddedSeconds }
    }

    private fun query(collection: Uri, sinceSeconds: Long, isVideo: Boolean): List<MediaItem> {
        val projection = arrayOf(
            MediaStore.MediaColumns._ID,
            MediaStore.MediaColumns.DISPLAY_NAME,
            MediaStore.MediaColumns.RELATIVE_PATH,
            MediaStore.MediaColumns.SIZE,
            MediaStore.MediaColumns.DATE_ADDED,
            MediaStore.MediaColumns.MIME_TYPE,
        )

        val selection = "${MediaStore.MediaColumns.DATE_ADDED} > ?"
        val args = arrayOf(sinceSeconds.toString())
        val sortOrder = "${MediaStore.MediaColumns.DATE_ADDED} ASC"

        val out = mutableListOf<MediaItem>()
        resolver.query(collection, projection, selection, args, sortOrder)?.use { cursor ->
            val idColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns._ID)
            val nameColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME)
            val pathColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.RELATIVE_PATH)
            val sizeColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE)
            val dateColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED)
            val mimeColumn = cursor.getColumnIndexOrThrow(MediaStore.MediaColumns.MIME_TYPE)

            while (cursor.moveToNext()) {
                val id = cursor.getLong(idColumn)
                out += MediaItem(
                    id = id,
                    uri = Uri.withAppendedPath(collection, id.toString()),
                    displayName = cursor.getString(nameColumn) ?: "unnamed",
                    relativePath = cursor.getString(pathColumn) ?: "",
                    sizeBytes = cursor.getLong(sizeColumn),
                    dateAddedSeconds = cursor.getLong(dateColumn),
                    mimeType = cursor.getString(mimeColumn) ?: "application/octet-stream",
                    isVideo = isVideo,
                )
            }
        }
        return out
    }

    /**
     * Read the original bytes.
     *
     * `openInputStream` on the MediaStore URI returns the file as stored. Do NOT route this through
     * an image decoder — re-encoding would silently alter the user's originals, and a backup tool
     * that changes your photos is not a backup tool.
     */
    fun readBytes(item: MediaItem): ByteArray =
        resolver.openInputStream(item.uri)?.use { it.readBytes() }
            ?: throw IllegalStateException("could not open ${item.uri}")

    /** The vault path a captured item maps to, e.g. `Camera Roll/2026/08/IMG_1234.jpg`. */
    fun vaultPathFor(item: MediaItem): String {
        val instant = java.time.Instant.ofEpochSecond(item.dateAddedSeconds)
        val date = instant.atZone(java.time.ZoneId.systemDefault()).toLocalDate()
        val month = date.monthValue.toString().padStart(2, '0')
        return "Camera Roll/${date.year}/$month/${item.displayName}"
    }

    companion object {
        /** Runtime permissions needed to enumerate media, by API level. */
        fun requiredPermissions(): Array<String> = when {
            Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU -> arrayOf(
                android.Manifest.permission.READ_MEDIA_IMAGES,
                android.Manifest.permission.READ_MEDIA_VIDEO,
            )
            else -> arrayOf(android.Manifest.permission.READ_EXTERNAL_STORAGE)
        }
    }
}
