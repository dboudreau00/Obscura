package dev.obscura.app

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.FileNotFoundException
import java.io.FilterInputStream
import java.io.FilterOutputStream
import java.io.InputStream
import java.io.OutputStream

/** A file that was chosen in the system's dialog. */
class IncomingFile private constructor(private val uri: Uri, val name: String, val size: Long) {

    fun open(context: Context): InputStream = context.contentResolver.openInputStream(uri) ?: throw FileNotFoundException(name)

    companion object {
        /**
         * Ask what it is called and how large it is.
         *
         * Some apps do not know the size of what they hand out. A vault has to know it before the first byte, so then the
         * file is read twice, once to count. That beats putting an unencrypted copy of it somewhere.
         */
        fun look(context: Context, uri: Uri): IncomingFile {
            var name = uri.lastPathSegment?.substringAfterLast('/') ?: "file"
            var size = -1L
            context.contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE), null, null, null)?.use { row ->
                if (row.moveToFirst()) {
                    if (!row.isNull(0)) name = row.getString(0)
                    if (!row.isNull(1)) size = row.getLong(1)
                }
            }
            val known = context.contentResolver.openAssetFileDescriptor(uri, "r")?.use { it.length } ?: -1
            if (known >= 0) size = known
            if (size < 0) size = context.contentResolver.openInputStream(uri)?.use(::count) ?: throw FileNotFoundException(name)
            return IncomingFile(uri, name.replace('/', '_'), size)
        }

        private fun count(stream: InputStream): Long {
            val buffer = ByteArray(1 shl 16)
            var total = 0L
            while (true) {
                val read = stream.read(buffer)
                if (read < 0) return total
                total += read
            }
        }
    }
}

/** Tells how many bytes have gone through so far. [onBytes] can throw to end it. */
class Metered(source: InputStream, private val onBytes: (Long) -> Unit) : FilterInputStream(source) {
    private var done = 0L

    override fun read(): Int = super.read().also { if (it >= 0) onBytes(++done) }

    override fun read(b: ByteArray, off: Int, len: Int): Int = `in`.read(b, off, len).also {
        if (it > 0) done += it
        onBytes(done)
    }
}

/** The same on the way out. */
fun Metered(target: OutputStream, onBytes: (Long) -> Unit): OutputStream = object : FilterOutputStream(target) {
    private var done = 0L

    override fun write(b: ByteArray, off: Int, len: Int) {
        out.write(b, off, len)
        done += len
        onBytes(done)
    }

    override fun write(b: Int) = write(byteArrayOf(b.toByte()), 0, 1)
}
