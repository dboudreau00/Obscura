package dev.obscura.app.media

import android.net.Uri
import androidx.media3.common.C
import androidx.media3.datasource.BaseDataSource
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import dev.obscura.crypto.ObscuraVault
import kotlin.math.min

/**
 * Media3 `DataSource` that plays a video straight out of the vault.
 *
 * This is the payoff for chunked encryption. Without it, watching a 3 GB video means downloading and
 * decrypting 3 GB first — which on a phone means "you cannot watch your own videos". With it,
 * scrubbing to the two-minute mark fetches only the ciphertext chunks covering that offset.
 *
 * The arithmetic lives in `ObscuraVault.contentRange`/`readRange`, in `:core-crypto`, where it is
 * tested against fixtures shared with the TypeScript implementation. This class is deliberately a
 * thin adapter: an off-by-one here plays static, and static is not a crash, so it would ship.
 *
 * Playback is by URI of the form `obscura:///Photos/2019/clip.mp4`, resolved against the currently
 * unlocked vault. If the vault is locked, opening fails — there is no cached plaintext to fall back
 * on, by design.
 */
@androidx.media3.common.util.UnstableApi
class EncryptedDataSource(
    private val vaultProvider: () -> ObscuraVault?,
) : BaseDataSource(/* isNetwork = */ true) {

    companion object {
        const val SCHEME = "obscura"

        fun uriFor(vaultPath: String): Uri =
            Uri.Builder().scheme(SCHEME).path("/${vaultPath.trimStart('/')}").build()
    }

    class Factory(private val vaultProvider: () -> ObscuraVault?) : DataSource.Factory {
        override fun createDataSource(): DataSource = EncryptedDataSource(vaultProvider)
    }

    private var uri: Uri? = null
    private var vaultPath: String? = null
    private var position: Long = 0
    private var bytesRemaining: Long = 0
    private var opened = false

    override fun open(dataSpec: DataSpec): Long {
        transferInitializing(dataSpec)

        val vault = vaultProvider() ?: throw IllegalStateException("vault is locked")
        val path = dataSpec.uri.path?.trimStart('/')
            ?: throw IllegalArgumentException("no vault path in ${dataSpec.uri}")

        // Reads only the 92-byte header, so opening a video does not pull its bytes.
        val plaintextSize = vault.headerOf(path).plaintextSize

        uri = dataSpec.uri
        vaultPath = path
        position = dataSpec.position
        bytesRemaining =
            if (dataSpec.length == C.LENGTH_UNSET.toLong()) plaintextSize - dataSpec.position
            else min(dataSpec.length, plaintextSize - dataSpec.position)

        if (bytesRemaining < 0) throw IllegalArgumentException("seek past end of ${dataSpec.uri}")

        opened = true
        transferStarted(dataSpec)
        return bytesRemaining
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (bytesRemaining == 0L) return C.RESULT_END_OF_INPUT

        val vault = vaultProvider() ?: throw IllegalStateException("vault was locked mid-playback")
        val path = vaultPath ?: throw IllegalStateException("read before open")

        val wanted = min(length.toLong(), bytesRemaining)
        val decrypted = vault.readRange(path, position, wanted)
        if (decrypted.isEmpty()) return C.RESULT_END_OF_INPUT

        decrypted.copyInto(buffer, offset)
        position += decrypted.size
        bytesRemaining -= decrypted.size
        bytesTransferred(decrypted.size)
        return decrypted.size
    }

    override fun getUri(): Uri? = uri

    override fun close() {
        if (opened) {
            opened = false
            transferEnded()
        }
        uri = null
        vaultPath = null
        position = 0
        bytesRemaining = 0
    }
    // No addTransferListener override: it is final in BaseDataSource, which already maintains the
    // listener list that transferStarted/bytesTransferred/transferEnded above feed.
}
