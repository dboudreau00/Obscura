package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.channels.FileChannel
import java.nio.file.AccessDeniedException
import java.nio.file.FileAlreadyExistsException
import java.nio.file.FileVisitResult
import java.nio.file.Files
import java.nio.file.NoSuchFileException
import java.nio.file.Path
import java.nio.file.SimpleFileVisitor
import java.nio.file.StandardCopyOption.ATOMIC_MOVE
import java.nio.file.StandardCopyOption.REPLACE_EXISTING
import java.nio.file.StandardOpenOption.CREATE_NEW
import java.nio.file.StandardOpenOption.WRITE
import java.nio.file.attribute.BasicFileAttributes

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
 * Pure JDK, so it lives in `:core-crypto` and is tested on the JVM like everything else.
 *
 * [create] makes the folder if it is missing. Off by default: a vault folder that has gone must be reported, and
 * making an empty one in its place turns "where is my vault" into "you have no vault".
 */
class FileSystemBackend(root: File, create: Boolean = false, override val isPrivate: Boolean = false) : StorageBackend {

    override val kind: String = "filesystem"

    private val root: File = root.canonicalFile

    /** The root of a drive already ends in a separator. A second one made every path "escape" from it. */
    private val rootPrefix: String = this.root.path.let { if (it.endsWith(File.separator)) it else it + File.separator }

    private val publishing = Any()

    init {
        if (create) this.root.mkdirs()
        assertRoot()
    }

    /**
     * Every operation needs the folder to be there, and none of them may bring it back.
     *
     * The folder can be moved, renamed or taken out while the app is open. Making it again let new files land in
     * a folder without a manifest, where nothing can open them, and report success.
     */
    private fun assertRoot() {
        if (!root.isDirectory) throw StorageGoneException(root.path)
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
        if (target != root && !target.path.startsWith(rootPrefix)) {
            throw StorageException("refusing to touch a path outside the vault: $path")
        }
        return target
    }

    /** Turn "no such file" into our own error, unless it is the whole folder that is missing. */
    private inline fun <T> reading(path: String, block: () -> T): T = try {
        block()
    } catch (_: java.io.FileNotFoundException) {
        assertRoot()
        throw NotFoundException("no such object: $path")
    } catch (_: NoSuchFileException) {
        assertRoot()
        throw NotFoundException("no such object: $path")
    }

    override fun put(path: String, data: ByteArray) = put(path, ByteArrayInputStream(data), data.size.toLong())

    override fun put(path: String, source: InputStream, length: Long, replace: Boolean) {
        val target = resolve(path)
        assertRoot()
        val folder = target.parentFile!!
        Files.createDirectories(folder.toPath())

        // Write to a temporary file, flush it to the disk, then rename. A half-written object that still parses as
        // a valid header is far worse than a missing one: it looks like data until you try to read it. Without
        // the flush a power cut can leave the new name on an empty file. The name is random because two writers
        // of one object would otherwise share the temporary file.
        val temp = File(folder, ".tmp-${ObscuraCrypto.toHex(ObscuraCrypto.randomBytes(8))}$TEMP_SUFFIX")
        try {
            FileChannel.open(temp.toPath(), CREATE_NEW, WRITE).use { channel ->
                val buffer = ByteArray(COPY_BUFFER)
                var written = 0L
                while (true) {
                    val read = source.read(buffer)
                    if (read < 0) break
                    val piece = ByteBuffer.wrap(buffer, 0, read)
                    while (piece.hasRemaining()) written += channel.write(piece)
                }
                if (written != length) throw SourceChangedException()
                channel.force(true)
            }
            publish(temp.toPath(), target.toPath(), replace)
        } finally {
            // Gone already when the rename worked. A leftover one is never listed.
            temp.delete()
        }
    }

    /**
     * Give a finished file its real name.
     *
     * One at a time: "only if it is not there" is a look and then a rename, and Windows refuses a rename while
     * another onto the same name is under way. Windows also refuses it while a sync tool or a scanner has the file
     * open, which they do for a moment right after it appears. A few short waits cover that.
     */
    private fun publish(from: Path, to: Path, replace: Boolean) = synchronized(publishing) {
        var attempt = 1
        while (true) {
            try {
                if (replace) Files.move(from, to, REPLACE_EXISTING, ATOMIC_MOVE) else Files.move(from, to)
                return@synchronized
            } catch (_: FileAlreadyExistsException) {
                throw AlreadyExistsException("There is already an object at ${to.fileName}.")
            } catch (error: AccessDeniedException) {
                if (attempt == 8 || !WINDOWS) throw error
                Thread.sleep(40L * attempt++)
            }
        }
    }

    override fun get(path: String, range: LongRange?): ByteArray {
        val target = resolve(path)
        return reading(path) {
            if (target.isDirectory) throw java.io.FileNotFoundException()
            // Ranged reads matter here as much as over HTTP: the vault reads a 92-byte header to learn
            // a file's size, and reading a 4 GB video to answer that would be absurd.
            RandomAccessFile(target, "r").use { file ->
                val size = file.length()
                val start = (range?.first ?: 0L).coerceIn(0, size)
                val endExclusive = (range?.let { it.last + 1 } ?: size).coerceIn(start, size)
                if (endExclusive - start > MAX_ARRAY) throw StorageException("This file is too large to read in one piece.")
                ByteArray((endExclusive - start).toInt()).also {
                    file.seek(start)
                    file.readFully(it)
                }
            }
        }
    }

    override fun open(path: String): InputStream {
        val target = resolve(path)
        return reading(path) {
            if (target.isDirectory) throw java.io.FileNotFoundException()
            target.inputStream()
        }
    }

    override fun list(prefix: String): List<String> = listObjects(prefix).map { it.path }

    override fun listObjects(prefix: String): List<StoredObject> {
        // Only the folder the prefix points into is read, and everything below it.
        val base = prefix.substringBeforeLast('/', "")
        val folder = if (base.isEmpty()) root else resolve(base)
        if (!folder.isDirectory) {
            // No such folder in the store is an ordinary answer. No store at all is not.
            assertRoot()
            return emptyList()
        }

        val found = ArrayList<StoredObject>()
        Files.walkFileTree(folder.toPath(), object : SimpleFileVisitor<Path>() {
            override fun visitFile(file: Path, attributes: BasicFileAttributes): FileVisitResult {
                val path = file.toFile().path.removePrefix(rootPrefix).replace(File.separatorChar, '/')
                if (attributes.isRegularFile && path.startsWith(prefix) && !path.endsWith(TEMP_SUFFIX)) {
                    found += StoredObject(path, attributes.size(), attributes.lastModifiedTime().toMillis())
                }
                return FileVisitResult.CONTINUE
            }

            override fun visitFileFailed(file: Path, error: IOException): FileVisitResult = when {
                // Removed while we were looking.
                error is NoSuchFileException -> FileVisitResult.CONTINUE
                // The root of a drive also holds folders that belong to the system and refuse to be read. Only
                // there, and only for folders that are not the vault's own, that is not a gap.
                error is AccessDeniedException && file.parent == root.toPath() && file.fileName.toString() != "d" ->
                    FileVisitResult.CONTINUE
                else -> throw error
            }
        })
        return found.sortedBy { it.path }
    }

    override fun delete(path: String) {
        val target = resolve(path)
        assertRoot()
        // Not File.delete: that answers false and the caller goes on as if the file were gone.
        Files.deleteIfExists(target.toPath())
    }

    override fun stat(path: String): Long? {
        // Not File.isFile: that answers "no" when it was refused or the card did not respond, and "there is no
        // vault here" is the one wrong answer that ends with a new vault over an old one.
        return try {
            Files.readAttributes(resolve(path).toPath(), BasicFileAttributes::class.java)
                .takeIf { it.isRegularFile }?.size()
        } catch (_: NoSuchFileException) {
            assertRoot()
            null
        }
    }

    override fun move(from: String, to: String) {
        val source = resolve(from)
        val target = resolve(to)
        assertRoot()
        if (!source.isFile) throw NotFoundException("no such object: $from")
        Files.createDirectories(target.parentFile!!.toPath())
        publish(source.toPath(), target.toPath(), replace = false)
    }

    /** Total bytes stored, for a settings screen. */
    /**
     * Delete what writes that never ended have left behind, such as most of a long video when the phone was switched
     * off. Only files last touched before [before], in epoch milliseconds: anything newer may still be written to.
     */
    fun removeUnfinished(before: Long) {
        root.walkTopDown().filter { UNFINISHED.matches(it.name) && it.isFile && it.lastModified() < before }.forEach { it.delete() }
    }

    fun usedBytes(): Long = listObjects("").sumOf { it.size }

    private companion object {
        /** Ending of a file that is still being written. Never listed, in any client. */
        const val TEMP_SUFFIX = ".tmp"

        /** Our own temporary names and nobody else's. Sync tools have theirs in the same folder. */
        val UNFINISHED = Regex("""\.tmp-[0-9a-f]{16}\.tmp""")
        const val COPY_BUFFER = 1 shl 18
        const val MAX_ARRAY = Int.MAX_VALUE - 8L
        val WINDOWS = File.separatorChar == '\\'
    }
}
