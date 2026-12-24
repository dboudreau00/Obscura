// Lint would rather have a library of its own for reading photos. All that is read here is which way is up.
@file:SuppressLint("ExifInterface")

package dev.obscura.app.media

import android.annotation.SuppressLint
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageDecoder
import android.graphics.Matrix
import android.media.ExifInterface
import android.os.Build
import dev.obscura.crypto.ObscuraException
import dev.obscura.crypto.ObscuraVault
import java.io.ByteArrayInputStream
import java.io.IOException
import java.nio.ByteBuffer
import kotlin.math.max

/** Turns a picture in the vault into one for the screen. Its bytes are decrypted into memory and nowhere else. */
object Pictures {
    /** More than any camera writes, and still a part of what a phone gives an app. */
    private const val LARGEST = 64L * 1024 * 1024

    /** Pixels along the longer side. Enough to look closely, and what every phone can draw. */
    private const val LONGEST_SIDE = 4096

    fun load(vault: ObscuraVault, path: String): Bitmap {
        val file = vault.openFile(path)
        if (file.size > LARGEST) throw ObscuraException("This picture is too large to show here. Save a copy to open it in another app.")
        val bytes = file.read(0, file.size)
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) decode(bytes) else decodeByHand(bytes)
        } catch (error: IOException) {
            throw ObscuraException("This picture cannot be shown. Save a copy to open it in another app.", error)
        } ?: throw ObscuraException("This picture cannot be shown. Save a copy to open it in another app.")
    }

    @androidx.annotation.RequiresApi(Build.VERSION_CODES.P)
    private fun decode(bytes: ByteArray): Bitmap = ImageDecoder.decodeBitmap(ImageDecoder.createSource(ByteBuffer.wrap(bytes))) { decoder, info, _ ->
        // Turned the right way up by the decoder.
        val longer = max(info.size.width, info.size.height)
        if (longer > LONGEST_SIDE) decoder.setTargetSampleSize((longer + LONGEST_SIDE - 1) / LONGEST_SIDE)
    }

    /** Android 8 has no decoder that does the rest as well. */
    private fun decodeByHand(bytes: ByteArray): Bitmap? {
        val options = BitmapFactory.Options().apply { inJustDecodeBounds = true }
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options)
        val longer = max(options.outWidth, options.outHeight)
        if (longer <= 0) return null
        options.inJustDecodeBounds = false
        options.inSampleSize = Integer.highestOneBit(max(1, (longer + LONGEST_SIDE - 1) / LONGEST_SIDE)).let { if (longer / it > LONGEST_SIDE) it * 2 else it }
        val bitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, options) ?: return null

        val turn = when (ExifInterface(ByteArrayInputStream(bytes)).getAttributeInt(ExifInterface.TAG_ORIENTATION, 1)) {
            ExifInterface.ORIENTATION_ROTATE_90 -> 90f
            ExifInterface.ORIENTATION_ROTATE_180 -> 180f
            ExifInterface.ORIENTATION_ROTATE_270 -> 270f
            else -> return bitmap
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.width, bitmap.height, Matrix().apply { postRotate(turn) }, true)
    }
}
