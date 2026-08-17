package dev.obscura.crypto

/**
 * Storage backend — the Kotlin mirror of `StorageBackend` in packages/crypto-core.
 *
 * Five dumb operations. Anything that can do them can back a bucket, which is what keeps Obscura
 * from being hostage to one vendor's API policy (docs/RESEARCH.md §5).
 *
 * **Blocking, not `suspend`, and that is deliberate.** Keeping this interface free of coroutines
 * keeps the whole vault layer in `:core-crypto`, which is pure JVM and therefore testable under
 * plain JUnit with no Android SDK, no emulator, and no Google account. `:app` wraps calls in
 * `withContext(Dispatchers.IO)`, which is where threading policy belongs anyway. The alternative —
 * `suspend` here — would drag the vault into `:app`, the one module that cannot currently be built
 * on this machine at all.
 */
interface StorageBackend {
    val kind: String

    fun put(path: String, data: ByteArray)

    /** [range] is an inclusive byte range. Byte-range reads are what make video seeking work. */
    fun get(path: String, range: LongRange? = null): ByteArray

    fun list(prefix: String): List<String>

    fun delete(path: String)

    /** Size in bytes, or null when the object does not exist. */
    fun stat(path: String): Long?

    /**
     * Relocate an object without moving its bytes.
     *
     * The default is correct everywhere — copy, verify, delete — but slow: trashing a 4 GB video
     * would cost 8 GB of transfer on someone's phone plan. Drive and the local filesystem can both
     * do it as a metadata change, so both override this.
     *
     * The ordering is not negotiable. Deleting the source before confirming the copy landed turns
     * a dropped connection into permanent data loss, and this runs on mobile networks by design.
     */
    fun move(from: String, to: String) {
        val data = get(from)
        put(to, data)
        if (stat(to) != data.size.toLong()) {
            throw StorageException("move of $from did not land at $to — the original is untouched")
        }
        delete(from)
    }
}

/** Extra capabilities needed to rewrite an existing remote file in place (see inplace.ts). */
interface RevisionCapableBackend : StorageBackend {
    fun getContent(fileId: String): ByteArray

    /** Replaces bytes while preserving the file's identity. Drive: `files.update` + media upload. */
    fun updateContent(fileId: String, data: ByteArray)

    fun listRevisions(fileId: String): List<Revision>

    fun deleteRevision(fileId: String, revisionId: String)
}

data class Revision(val id: String, val isHead: Boolean)

class StorageException(message: String, cause: Throwable? = null) : Exception(message, cause)

class NotFoundException(message: String) : Exception(message)

/** In-memory backend. Used by tests and by the app's demo mode. */
class MemoryBackend : StorageBackend {
    override val kind: String = "memory"
    val objects = LinkedHashMap<String, ByteArray>()

    override fun put(path: String, data: ByteArray) {
        objects[path] = data.copyOf()
    }

    override fun get(path: String, range: LongRange?): ByteArray {
        val data = objects[path] ?: throw NotFoundException("no such object: $path")
        if (range == null) return data.copyOf()
        val start = range.first.toInt().coerceIn(0, data.size)
        // Inclusive end, matching HTTP Range semantics — the same convention the TypeScript
        // backends use, so a range bug shows up on both sides or neither.
        val end = (range.last.toInt() + 1).coerceIn(start, data.size)
        return data.copyOfRange(start, end)
    }

    override fun list(prefix: String): List<String> = objects.keys.filter { it.startsWith(prefix) }.sorted()

    override fun delete(path: String) {
        objects.remove(path)
    }

    override fun stat(path: String): Long? = objects[path]?.size?.toLong()
}
