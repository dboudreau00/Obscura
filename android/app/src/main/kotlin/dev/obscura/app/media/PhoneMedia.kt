// Lint would rather have a library of its own for reading photos. The platform's reader is enough for a hint.
@file:SuppressLint("ExifInterface")

package dev.obscura.app.media

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.pm.PackageManager
import android.database.Cursor
import android.media.ExifInterface
import android.media.MediaMetadataRetriever
import android.net.Uri
import android.os.Build
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import androidx.core.content.ContextCompat
import dev.obscura.crypto.MediaItem
import dev.obscura.crypto.MediaSource
import dev.obscura.crypto.OpenMedia
import java.io.FileNotFoundException

/**
 * The phone's photos and videos, through Android's media index.
 *
 * This is the highest-value feature in the product, and the research is why: deleting a photo from Google Photos leaves
 * it readable for up to about eight months (docs/RESEARCH.md section 3.6). A photo that is encrypted *before* it is ever
 * uploaded has no such tail, because there was never a readable copy on Google's servers.
 *
 * With access to some photos only (Android 14 and later) every query simply returns those. That is a permanent and
 * perfectly good answer, not a step on the way to all of them.
 */
class PhoneMedia(private val context: Context) : MediaSource {
    private val uris = HashMap<String, Uri>()

    /**
     * Everything the app may see, photos first and then videos.
     *
     * What another app is still writing is not in the list. It turns up later with the date on which that began, which
     * is why the backup keeps a set of what is stored and not a date up to which everything is.
     */
    fun items(includeVideo: Boolean): List<MediaItem> {
        val found = query(MediaStore.Images.Media.EXTERNAL_CONTENT_URI)
        return if (includeVideo) found + query(MediaStore.Video.Media.EXTERNAL_CONTENT_URI) else found
    }

    private fun query(collection: Uri): List<MediaItem> {
        val columns = buildList {
            add(MediaStore.MediaColumns._ID)
            add(MediaStore.MediaColumns.DISPLAY_NAME)
            add(MediaStore.MediaColumns.DATE_ADDED)
            add(MediaStore.MediaColumns.SIZE)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) add(MediaStore.MediaColumns.VOLUME_NAME)
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) add(MediaStore.MediaColumns.GENERATION_ADDED)
        }
        val rows = context.contentResolver.query(collection, columns.toTypedArray(), null, null, null)
            ?: throw IllegalStateException("The list of photos is not available.")
        return rows.use {
            buildList(it.count) {
                while (it.moveToNext()) {
                    val id = it.getLong(0)
                    val added = it.getLong(2)
                    val item = MediaItem(keyOf(it, id, added), it.getString(1) ?: "$id", added)
                    uris[item.key] = Uri.withAppendedPath(collection, id.toString())
                    add(item)
                }
            }
        }
    }

    private val versions = HashMap<String, String>()

    /**
     * A name for this row that no other photo ever gets.
     *
     * The number alone is not one. The index is sometimes built anew, and the numbers start over with it. Its version
     * changes then. The generation is the one of adding and not of the last change, because marking a photo as a favorite
     * is a change too, and no reason to store it again.
     */
    private fun keyOf(row: Cursor, id: Long, added: Long): String {
        val volume = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) row.getString(4) ?: MediaStore.VOLUME_EXTERNAL else "external"
        val version = versions.getOrPut(volume) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                // A card that has just been taken out has no version any more.
                runCatching { MediaStore.getVersion(context, volume) }.getOrDefault("")
            } else {
                MediaStore.getVersion(context)
            }
        }
        val generation = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) row.getLong(5).toString() else "$added-${row.getLong(3)}"
        return "$version|$volume|$id|$generation"
    }

    // ── content ──────────────────────────────────────────────────────────────

    /** Android 10 and later take the place out of a photo unless the app may know it. */
    override val keepsLocations: Boolean get() = keepsLocations(context)

    /**
     * The original bytes, never through an image decoder: encoding a photo again changes it, and a backup that changes
     * photos is not a backup.
     */
    override fun open(item: MediaItem): OpenMedia {
        val file = file(item)
        return OpenMedia(file.statSize, ParcelFileDescriptor.AutoCloseInputStream(file))
    }

    private fun file(item: MediaItem): ParcelFileDescriptor {
        val uri = uris[item.key] ?: throw FileNotFoundException(item.key)
        // Asking for the original without being allowed to raises an error instead of giving the other one.
        val asked = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && keepsLocations) MediaStore.setRequireOriginal(uri) else uri
        return context.contentResolver.openFileDescriptor(asked, "r") ?: throw FileNotFoundException(item.key)
    }

    override fun hasLocation(item: MediaItem): Boolean = file(item).use { file ->
        if ("video" in uris.getValue(item.key).pathSegments) {
            val video = MediaMetadataRetriever()
            try {
                video.setDataSource(file.fileDescriptor)
                video.extractMetadata(MediaMetadataRetriever.METADATA_KEY_LOCATION) != null
            } catch (_: RuntimeException) {
                // Not a video this phone can take apart. A copy too many is better than a place that is gone.
                true
            } finally {
                video.release()
            }
        } else {
            @Suppress("DEPRECATION")
            ParcelFileDescriptor.AutoCloseInputStream(file).use { ExifInterface(it).getLatLong(FloatArray(2)) }
        }
    }

    companion object {
        fun keepsLocations(context: Context): Boolean = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_MEDIA_LOCATION) == PackageManager.PERMISSION_GRANTED
    }
}
