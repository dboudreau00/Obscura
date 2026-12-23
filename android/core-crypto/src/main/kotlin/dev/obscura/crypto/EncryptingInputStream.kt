package dev.obscura.crypto

import java.io.InputStream

/**
 * The ciphertext of a file, produced as it is read, so that memory does not grow with the file.
 *
 * The size goes into the authenticated header, which comes first, so it has to be known up front. A source that
 * turns out shorter or longer than announced fails the read instead of producing a file whose header is wrong.
 *
 * The end of the stream is reported only after two checks: the source has no more bytes, and the vault is still
 * unlocked. A backend reads to the end before it makes the object visible, which is what turns those checks into
 * "nothing was stored" (spec section 2).
 *
 * Does not close [source]. Whoever opened it does.
 */
internal class EncryptingInputStream(
    private val source: InputStream,
    length: Long,
    private val key: ObscuraCrypto.MasterKey,
    vaultId: String,
    chunkSize: Int,
) : InputStream() {
    private val header: ObscuraCrypto.ContentHeader
    private val cipher: ObscuraCrypto.ChunkCipher
    private val plain = ByteArray(minOf(chunkSize.toLong(), length).toInt())
    private val ready = ByteArray(maxOf(ObscuraCrypto.HEADER_LEN, plain.size + ObscuraCrypto.GCM_TAG_LEN))
    private var at = 0
    private var available: Int
    private var next = 0
    private var ended = false

    init {
        val (bytes, parsed) = ObscuraCrypto.buildHeader(key.encKey, vaultId, length, chunkSize)
        header = parsed
        cipher = ObscuraCrypto.ChunkCipher(parsed)
        bytes.copyInto(ready)
        available = bytes.size
    }

    override fun read(): Int {
        val one = ByteArray(1)
        return if (read(one, 0, 1) < 0) -1 else one[0].toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        if (len == 0) return 0
        if (at == available && !advance()) return -1
        val take = minOf(len, available - at)
        ready.copyInto(b, off, at, at + take)
        at += take
        return take
    }

    private fun advance(): Boolean {
        if (next < header.chunkCount) {
            val length = header.chunkLength(next)
            if (source.readFully(plain, length) < length) throw SourceChangedException()
            available = cipher.seal(next, plain, 0, length, ready, 0)
            at = 0
            next++
            return true
        }
        if (!ended) {
            if (source.read() >= 0) throw SourceChangedException()
            key.assertLive()
            ended = true
        }
        return false
    }

    override fun close() = plain.fill(0)
}

/** Read until [length] bytes are in [into] or the stream ends. Returns how many. */
internal fun InputStream.readFully(into: ByteArray, length: Int = into.size): Int {
    var at = 0
    while (at < length) {
        val read = read(into, at, length - at)
        if (read < 0) break
        at += read
    }
    return at
}
