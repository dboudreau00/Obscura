package dev.obscura.app.media

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.common.PlaybackException
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceException
import androidx.media3.datasource.DataSpec
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.VaultLockedException
import java.io.IOException
import kotlin.math.min

/**
 * Plays a video straight out of the vault.
 *
 * This is the payoff for encrypting in chunks. Going to minute two reads the chunks there and not the three gigabytes
 * before it, and nothing that is decrypted ever touches the storage. The arithmetic is in [ObscuraVault], where it is
 * tested against the fixtures that all implementations share. This class only adapts it.
 *
 * Locked in the middle of playing, it stops: there is no readable copy to fall back on.
 */
@androidx.media3.common.util.UnstableApi
class EncryptedDataSource(private val vault: () -> ObscuraVault?) : BaseDataSource(/* isNetwork = */ false) {

    class Factory(private val vault: () -> ObscuraVault?) : DataSource.Factory {
        override fun createDataSource(): DataSource = EncryptedDataSource(vault)
    }

    private var uri: Uri? = null
    private var file: ObscuraVault.OpenFile? = null
    private var position = 0L
    private var remaining = 0L

    /** A decrypted piece. The player asks for a few kilobytes at a time, and each question would decrypt a chunk. */
    private var piece = ByteArray(0)
    private var pieceAt = 0L

    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)
        val open = reading { (vault() ?: throw VaultLockedException()).openFile(dataSpec.uri.path.orEmpty().removePrefix("/")) }
        if (dataSpec.position > open.size) throw DataSourceException(PlaybackException.ERROR_CODE_IO_READ_POSITION_OUT_OF_RANGE)
        uri = dataSpec.uri
        file = open
        position = dataSpec.position
        remaining = open.size - position
        if (dataSpec.length != C.LENGTH_UNSET.toLong()) remaining = min(remaining, dataSpec.length)
        transferStarted(dataSpec)
        return remaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (remaining == 0L) return C.RESULT_END_OF_INPUT
        if (position !in pieceAt..<pieceAt + piece.size) {
            piece = reading { checkNotNull(file).read(position, PIECE) }
            pieceAt = position
        }
        val from = (position - pieceAt).toInt()
        val take = min(min(length.toLong(), remaining), (piece.size - from).toLong()).toInt()
        piece.copyInto(buffer, offset, from, from + take)
        position += take
        remaining -= take
        bytesTransferred(take)
        return take
    }

    /** The player knows what to do with an [IOException] and dies of anything else. */
    private inline fun <T> reading(act: () -> T): T = try {
        act()
    } catch (error: IOException) {
        throw error
    } catch (error: Exception) {
        throw IOException(error)
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        piece.fill(0)
        piece = ByteArray(0)
        if (file != null) {
            file = null
            transferEnded()
        }
        uri = null
    }

    companion object {
        private const val PIECE = 1L shl 20

        fun uriFor(path: String): Uri = Uri.Builder().scheme("obscura").path("/$path").build()
    }
}
