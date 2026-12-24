package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.InputStream

/** An object as a listing sees it, without opening it. [modified] is in epoch milliseconds, if known. */
data class StoredObject(val path: String, val size: Long, val modified: Long? = null)

/**
 * Storage backend — the Kotlin mirror of `StorageBackend` in packages/crypto-core.
 *
 * A few dumb operations. Anything that can do them can back a bucket, which is what keeps Obscura
 * from being hostage to one vendor's API policy (docs/RESEARCH.md §5).
 *
 * **Blocking, not `suspend`, and that is deliberate.** Keeping this interface free of coroutines
 * keeps the whole vault layer in `:core-crypto`, which is pure JVM and therefore testable under
 * plain JUnit with no Android SDK, no emulator, and no Google account. `:app` wraps calls in
 * `withContext(Dispatchers.IO)`, which is where threading policy belongs anyway.
 */
interface StorageBackend {
    val kind: String

    /**
     * Whether nobody but this app can write here, so that whatever is found here was put here by the app. False for every
     * place that someone else can reach, and for one that does not know.
     */
    val isPrivate: Boolean get() = false

    /** Store an object, replacing the one that has this name. */
    fun put(path: String, data: ByteArray)

    /**
     * Store an object of a known length from a stream.
     *
     * [source] is read to its end before the object becomes visible, and nothing is stored if that read throws or
     * gives a different number of bytes. With [replace] false an object that already has this name stays as it is,
     * and the call fails with [AlreadyExistsException].
     *
     * Optional: a backend that does not override this holds the object in memory once.
     */
    fun put(path: String, source: InputStream, length: Long, replace: Boolean = true) {
        val data = source.readBytes()
        if (data.size.toLong() != length) throw SourceChangedException()
        if (!replace && stat(path) != null) throw AlreadyExistsException("There is already an object at $path.")
        put(path, data)
    }

    /** [range] is an inclusive byte range. Byte-range reads are what make video seeking work. */
    fun get(path: String, range: LongRange? = null): ByteArray

    /** Read an object from its start, a piece at a time. Optional: the default holds it in memory. */
    fun open(path: String): InputStream = ByteArrayInputStream(get(path))

    /** Every object whose path starts with [prefix], at any depth. An empty prefix is the whole store. */
    fun list(prefix: String): List<String>

    /** The same with sizes. Optional: the default asks for each object in turn. */
    fun listObjects(prefix: String): List<StoredObject> = list(prefix).map { StoredObject(it, stat(it) ?: 0) }

    /** Delete an object. One that is not there is not an error; one that will not go is. */
    fun delete(path: String)

    /** Size in bytes, or null when the object does not exist. A check that fails throws. */
    fun stat(path: String): Long?

    /**
     * Give an object another path. Never replaces: an occupied target fails with [AlreadyExistsException].
     *
     * The default is correct everywhere — copy, verify, delete — but slow: trashing a 4 GB video
     * would cost 8 GB of transfer on someone's phone plan. Drive and the local filesystem can both
     * do it as a metadata change, so both override this.
     *
     * The ordering is not negotiable. Deleting the source before confirming the copy landed turns
     * a dropped connection into permanent data loss, and this runs on mobile networks by design.
     */
    fun move(from: String, to: String) {
        if (stat(to) != null) throw AlreadyExistsException("There is already an object at $to.")
        val data = get(from)
        put(to, data)
        if (stat(to) != data.size.toLong()) {
            throw StorageException("The file could not be moved. It is still in its old place.")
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

/** In-memory backend. Used by tests and by the app's demo mode. */
class MemoryBackend : StorageBackend {
    override val kind: String = "memory"
    override val isPrivate = true
    val objects = LinkedHashMap<String, ByteArray>()

    override fun put(path: String, data: ByteArray) = synchronized(objects) {
        objects[path] = data.copyOf()
    }

    override fun get(path: String, range: LongRange?): ByteArray {
        val data = synchronized(objects) { objects[path] } ?: throw NotFoundException("no such object: $path")
        if (range == null) return data.copyOf()
        val start = range.first.coerceIn(0, data.size.toLong()).toInt()
        // Inclusive end, matching HTTP Range semantics — the same convention the TypeScript
        // backends use, so a range bug shows up on both sides or neither.
        val end = (range.last + 1).coerceIn(start.toLong(), data.size.toLong()).toInt()
        return data.copyOfRange(start, end)
    }

    override fun list(prefix: String): List<String> =
        synchronized(objects) { objects.keys.filter { it.startsWith(prefix) } }.sorted()

    override fun delete(path: String) {
        synchronized(objects) { objects.remove(path) }
    }

    override fun stat(path: String): Long? = synchronized(objects) { objects[path]?.size?.toLong() }
}
