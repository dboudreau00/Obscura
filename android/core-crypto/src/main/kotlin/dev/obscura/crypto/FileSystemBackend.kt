package dev.obscura.crypto

import java.io.File
import java.io.RandomAccessFile

/**
 * A vault on the local filesystem.
 *
 * Two reasons this exists rather than being a test convenience:
 *
 *  1. **The app has to be usable before Google is.** Without a working storage target the first
 *     screen is a dead end — "connect an account" with nothing to connect. A local vault makes the
 *     whole product exercisable end-to-end today, including camera-roll backup.
 *  2. **Not everyone wants a cloud.** The premise here is not trusting a large provider with your
 *     data; "so use a different large provider" is a weak conclusion. A vault in app-private
 *     storage, or on an SD card, is a legitimate destination.
 *
 * Pure `java.io`, so it lives in `:core-crypto` and is tested on the JVM like everything else.
 */
class FileSystemBackend(root: File) : StorageBackend {

    override val kind: String = "filesystem"

    private val root: File = root.canonicalFile

    init {
        if (!this.root.exists() && !this.root.mkdirs()) {
            throw StorageException("could not create vault directory ${this.root}")
        }
        if (!this.root.isDirectory) throw StorageException("${this.root} is not a directory")
    }

    /**
     * Map an object path to a file, refusing anything that escapes the root.
     *
     * Object paths are derived from HMACs and base32, so they *should* never contain `..`. This
     * checks anyway: the cost is one string comparison, and the failure mode it prevents is writing
     * user files to arbitrary locations on the device.
     */
    private fun resolve(path: String): File {
        val target = File(root, path).canonicalFile
        val rootPath = root.path + File.separator
        if (target != root && !target.path.startsWith(rootPath)) {
            throw StorageException("refusing to touch a path outside the vault: $path")
        }
        return target
    }

    override fun put(path: String, data: ByteArray) {
        val target = resolve(path)
        target.parentFile?.mkdirs()

        // Write to a temporary file and rename. A half-written object that still parses as a valid
        // header is far worse than a missing one — it looks like data until you try to read it.
        val temp = File(target.parentFile, "${target.name}.tmp")
        try {
            temp.writeBytes(data)
            if (!temp.renameTo(target)) {
                // Windows and some Android volumes refuse a rename onto an existing file.
                if (!target.delete() || !temp.renameTo(target)) {
                    throw StorageException("could not replace $path")
                }
            }
        } finally {
            if (temp.exists()) temp.delete()
        }
    }

    override fun get(path: String, range: LongRange?): ByteArray {
        val target = resolve(path)
        if (!target.isFile) throw NotFoundException("no such object: $path")

        if (range == null) return target.readBytes()

        // Ranged reads matter here as much as over HTTP: the vault reads a 92-byte header to learn
        // a file's size, and reading a 4 GB video to answer that would be absurd.
        RandomAccessFile(target, "r").use { file ->
            val start = range.first.coerceIn(0, file.length())
            val endExclusive = (range.last + 1).coerceIn(start, file.length())
            val out = ByteArray((endExclusive - start).toInt())
            file.seek(start)
            file.readFully(out)
            return out
        }
    }

    override fun list(prefix: String): List<String> {
        val base = resolve(prefix.trimEnd('/'))
        if (!base.isDirectory) return emptyList()
        return base.listFiles()
            .orEmpty()
            .filter { it.isFile && !it.name.endsWith(".tmp") }
            .map { if (prefix.isEmpty()) it.name else "${prefix.trimEnd('/')}/${it.name}" }
            .sorted()
    }

    override fun delete(path: String) {
        resolve(path).delete()
    }

    override fun stat(path: String): Long? {
        val target = resolve(path)
        return if (target.isFile) target.length() else null
    }

    override fun move(from: String, to: String) {
        val source = resolve(from)
        if (!source.isFile) throw NotFoundException("no such object: $from")
        val target = resolve(to)
        target.parentFile?.mkdirs()
        if (!source.renameTo(target)) {
            if (!target.delete() || !source.renameTo(target)) {
                throw StorageException("could not move $from to $to")
            }
        }
    }

    /** Total bytes stored, for a settings screen. */
    fun usedBytes(): Long = root.walkTopDown().filter { it.isFile }.sumOf { it.length() }
}
