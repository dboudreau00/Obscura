package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.FileNotFoundException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * A folder the person picked, as Android's storage access framework hands it out.
 *
 * It looks like a file system and promises much less. What the calls really do was tried out on a phone and is written
 * here, because every line of it has cost someone a file:
 *
 *  - Making a document with a taken name gives it another one, `name (1)`. So does renaming onto a taken name, and the
 *    file that was there stays. Nothing ever replaces anything.
 *  - Writing empties the document the moment it is opened.
 *  - Every call goes to another process and takes milliseconds, not microseconds.
 *
 * A document that is not there is a [FileNotFoundException], and a folder that may not be used any more a
 * [SecurityException].
 */
interface DocumentTree {
    /** [id] is whatever the provider calls it, and may change with the name. [modified] is in epoch milliseconds. */
    data class Node(val id: String, val name: String, val isFolder: Boolean, val size: Long, val modified: Long?)

    /** The picked folder itself, or null when it is gone or may not be used any more. */
    fun root(): Node?

    /** What the document is now, or null when it is gone. */
    fun find(id: String): Node?

    fun children(folder: String): List<Node>

    /** The result says which name it got. */
    fun create(folder: String, name: String, isFolder: Boolean): Node

    /** The result says which name it got. */
    fun rename(id: String, name: String): Node

    fun move(id: String, from: String, to: String): Node

    fun delete(id: String)

    /** Read from [from] on. Going there must not read what is before it. */
    fun read(id: String, from: Long = 0): InputStream

    /** Empty the document and write it anew. What was written is on the disk when this returns. */
    fun write(id: String, act: (OutputStream) -> Unit)
}

/**
 * A vault in a [DocumentTree].
 *
 * Listings are kept, because asking for each object made a thousand photos take nine minutes and not one. While
 * something is written, what is not in the listing is taken for absent. If another device put it there in the meantime,
 * the provider gives the new object another name, and that is noticed.
 *
 * [label] names the folder in messages.
 */
class TreeBackend(
    private val tree: DocumentTree,
    private val label: String,
    /** Up to this size an object is moved by copying it. See [move]. */
    private val copiedUpTo: Long = 32L * 1024 * 1024,
) : StorageBackend {
    override val kind = "folder"

    private class Folder(val id: String, val entries: HashMap<String, DocumentTree.Node>)

    /** Listings by path, the picked folder under "". Guards itself and every change of names. */
    private val folders = HashMap<String, Folder>()

    /** The small files that say where a folder of the vault is. Each path into the vault goes through several. */
    private val pointers = HashMap<String, ByteArray>()

    /** Forget what is known, to see what other devices have done. */
    fun refresh() = synchronized(folders) {
        folders.clear()
        pointers.clear()
    }

    // ── finding things ───────────────────────────────────────────────────────

    /** Turn the provider's errors into ours, and tell a missing object from a missing folder. */
    private inline fun <T> asking(path: String, act: () -> T): T = try {
        act()
    } catch (_: FileNotFoundException) {
        assertRoot()
        throw NotFoundException("no such object: $path")
    } catch (error: SecurityException) {
        assertRoot()
        throw StorageException("Android does not let Obscura use a file in the vault folder.", error)
    }

    private fun assertRoot() {
        val root = try {
            tree.root()
        } catch (_: SecurityException) {
            null
        }
        if (root == null) throw StorageGoneException(label)
    }

    private fun read(path: String, id: String): Folder =
        Folder(id, tree.children(id).associateByTo(HashMap()) { it.name }).also { folders[path] = it }

    /** A folder of the tree. Asks again for each level that does not have the next one, when [fresh] is wanted. */
    private fun folder(path: String, fresh: Boolean): Folder? = synchronized(folders) {
        folders[path]?.let { return it }
        if (path.isEmpty()) return read("", tree.root()?.id ?: throw StorageGoneException(label))
        val above = path.substringBeforeLast('/', "")
        val name = path.substringAfterLast('/')
        val parent = folder(above, fresh) ?: return null
        val node = parent.entries[name] ?: if (fresh) read(above, parent.id).entries[name] else null
        return node?.takeIf { it.isFolder }?.let { read(path, it.id) }
    }

    /** The same, made if it is missing. */
    private fun ensureFolder(path: String): Folder = synchronized(folders) {
        folder(path, fresh = false)?.let { return it }
        val above = path.substringBeforeLast('/', "")
        val name = path.substringAfterLast('/')
        val parent = ensureFolder(above)
        val made = tree.create(parent.id, name, isFolder = true)
        if (made.name == name) {
            parent.entries[name] = made
            return Folder(made.id, HashMap()).also { folders[path] = it }
        }
        // Another device was first. Its folder is the one, and ours is an empty stranger.
        tree.delete(made.id)
        read(above, parent.id)
        return folder(path, fresh = true) ?: throw StorageException("The folder $name could not be made.")
    }

    /** Ask again what is in a folder. */
    private fun relist(path: String): Folder? {
        folders.remove(path)
        return folder(path, fresh = true)
    }

    private fun folderOf(path: String) = path.substringBeforeLast('/', "")
    private fun nameOf(path: String) = path.substringAfterLast('/')

    /** An object for reading. When it is not in the listing someone may have added it, so that is asked for again. */
    private fun node(path: String): DocumentTree.Node = synchronized(folders) {
        folder(folderOf(path), fresh = false)?.entries?.get(nameOf(path))?.let { return it }
        relist(folderOf(path))?.entries?.get(nameOf(path)) ?: throw FileNotFoundException(path)
    }

    /** Drop what is known about an object that turned out to be different. */
    private fun forget(path: String): Unit = synchronized(folders) {
        folders.remove(folderOf(path))
        pointers.remove(path)
    }

    // ── reading ──────────────────────────────────────────────────────────────

    override fun get(path: String, range: LongRange?): ByteArray {
        val isPointer = path.endsWith(".obsd")
        if (isPointer) synchronized(folders) { pointers[path] }?.let { return if (range == null) it else it.sliceArray(range.first.toInt()..minOf(range.last, it.size - 1L).toInt()) }
        return asking(path) {
            if (path == VaultManifest.MANIFEST_PATH) return@asking readManifest()
            reading(path) { node ->
                if (range == null) {
                    tree.read(node.id).use { it.readBytes() }.also { if (isPointer) synchronized(folders) { pointers[path] = it } }
                } else {
                    val wanted = (range.last - range.first + 1).toInt()
                    tree.read(node.id, range.first).use { source -> ByteArray(wanted).let { it.copyOf(source.readFully(it, wanted)) } }
                }
            }
        }
    }

    override fun open(path: String): InputStream = asking(path) { reading(path) { tree.read(it.id) } }

    /** Try once more with a new listing when the kept one was wrong: another device may have replaced the object. */
    private inline fun <T> reading(path: String, act: (DocumentTree.Node) -> T): T = try {
        act(node(path))
    } catch (_: FileNotFoundException) {
        forget(path)
        act(node(path))
    }

    override fun stat(path: String): Long? = asking(path) {
        val known = synchronized(folders) { folder(folderOf(path), fresh = false)?.entries?.get(nameOf(path)) }?.takeIf { !it.isFolder }
        // Everything that is written asks for the manifest first, to be sure that this is still a vault. A kept answer
        // would be worth nothing.
        if (path != VaultManifest.MANIFEST_PATH) return@asking known?.size
        val now = known?.let { tree.find(it.id) } ?: synchronized(folders) { relist("")?.entries?.get(path) }
        if (now == null) assertRoot()
        now?.size
    }

    override fun list(prefix: String): List<String> = listObjects(prefix).map { it.path }

    /** Always asks the provider, for this folder and everything below it. */
    override fun listObjects(prefix: String): List<StoredObject> = asking(prefix) {
        val top = prefix.substringBeforeLast('/', "")
        fun walk(): List<StoredObject> {
            val found = ArrayList<StoredObject>()
            fun collect(path: String, folder: Folder) {
                for (node in folder.entries.values) {
                    val child = if (path.isEmpty()) node.name else "$path/${node.name}"
                    if (!child.startsWith(prefix)) continue
                    if (node.isFolder) collect(child, read(child, node.id))
                    else if (!node.name.endsWith(TEMP_SUFFIX)) found += StoredObject(child, node.size, node.modified)
                }
            }
            relist(top)?.let { collect(top, it) } ?: assertRoot()
            return found
        }
        synchronized(folders) {
            try {
                walk()
            } catch (_: FileNotFoundException) {
                // A folder on the way was replaced by another device. Its old number leads nowhere.
                refresh()
                walk()
            }
        }.sortedBy { it.path }
    }

    // ── writing ──────────────────────────────────────────────────────────────

    override fun put(path: String, data: ByteArray) = put(path, ByteArrayInputStream(data), data.size.toLong())

    override fun put(path: String, source: InputStream, length: Long, replace: Boolean) = asking<Unit>(path) {
        val name = nameOf(path)
        fun begin(): Pair<Folder, DocumentTree.Node?> {
            val folder = ensureFolder(folderOf(path))
            val old = synchronized(folders) { folder.entries[name] }
            if (old != null && !replace) throw AlreadyExistsException("There is already an object at $path.")
            // Complete under another name first. A half-written object that looks like a whole one is worse than none.
            return folder to if (old != null && path == VaultManifest.MANIFEST_PATH) null else tree.create(folder.id, tempName(name), isFolder = false)
        }
        val (folder, temp) = try {
            begin()
        } catch (_: FileNotFoundException) {
            // The folder was replaced by another device. Nothing has been read from the source yet.
            refresh()
            begin()
        }
        if (temp == null) return@asking replaceManifest(folder, source.readBytes())

        try {
            var count = 0L
            tree.write(temp.id) { out ->
                val buffer = ByteArray(COPY_BUFFER)
                while (true) {
                    val read = source.read(buffer)
                    if (read < 0) break
                    out.write(buffer, 0, read)
                    count += read
                }
            }
            if (count != length) throw SourceChangedException()
        } catch (error: Throwable) {
            discard(temp.id)
            throw error
        }
        synchronized(folders) {
            folder.entries[name] = publish(path, folder, temp, replace).copy(size = length, modified = System.currentTimeMillis())
            pointers.remove(path)
        }
    }

    /**
     * Rename or move a document, and look for it when the provider says that this failed. [folder] and [name] are where
     * it is to be afterwards.
     *
     * Android 9 does as it is told and then reports that the old document is missing. Taken at its word, each object
     * would stay under a name that nothing looks for.
     */
    private fun relocate(id: String, folder: Folder, name: String, act: () -> DocumentTree.Node): DocumentTree.Node = try {
        act()
    } catch (error: FileNotFoundException) {
        if (tree.find(id) != null) throw error
        val known = folder.entries.values.mapTo(HashSet()) { it.id }
        // If the name was taken it got a number, and what has the name itself is not ours.
        tree.children(folder.id).filter { it.id !in known && ObscuraCrypto.isVariant(it.name, name) }.maxByOrNull { it.name.length } ?: throw error
    }

    private fun rename(node: DocumentTree.Node, folder: Folder, name: String) = relocate(node.id, folder, name) { tree.rename(node.id, name) }

    private fun move(node: DocumentTree.Node, from: Folder, to: Folder) = relocate(node.id, to, node.name) { tree.move(node.id, from.id, to.id) }

    /**
     * Give a finished object its real name.
     *
     * The name it asks for is not always the one it gets, so that is looked at each time. An object under another name
     * is lost to the vault.
     */
    private fun publish(path: String, folder: Folder, finished: DocumentTree.Node, replace: Boolean): DocumentTree.Node {
        val name = nameOf(path)
        var current = finished
        try {
            repeat(3) {
                if (replace) folder.entries.remove(name)?.let { tree.delete(it.id) }
                current = rename(current, folder, name)
                if (current.name == name) return current
                // Another device has the name since the listing was made.
                current = rename(current, folder, tempName(name))
                folder.entries.clear()
                tree.children(folder.id).filter { it.id != current.id }.associateByTo(folder.entries) { it.name }
                if (!replace) throw AlreadyExistsException("There is already an object at $path.")
            }
            throw StorageException("The object could not get its name.")
        } catch (error: Throwable) {
            discard(current.id)
            throw error
        }
    }

    private fun discard(id: String) {
        try {
            tree.delete(id)
        } catch (_: IOException) {
            // It is never listed, and the next start clears it away.
        } catch (_: SecurityException) {
            // The folder is gone, and with it this.
        }
    }

    override fun delete(path: String) = asking(path) {
        synchronized(folders) {
            // Not in the listing: someone may have added it since, and "deleted" has to be true.
            val folder = folder(folderOf(path), fresh = true)?.takeIf { nameOf(path) in it.entries } ?: relist(folderOf(path))
            val node = folder?.entries?.remove(nameOf(path))
            pointers.remove(path)
            if (node != null) {
                try {
                    tree.delete(node.id)
                } catch (_: FileNotFoundException) {
                    assertRoot()
                }
            }
        }
    }

    override fun move(from: String, to: String) = asking(from) {
        val node = node(from)
        if (node.size <= copiedUpTo) {
            // Between moving and renaming an object is under a name that nothing can read, and phones are switched off
            // at any time. A copy never is.
            open(from).use { put(to, it, node.size, replace = false) }
            delete(from)
            return@asking
        }
        // For a long video a copy would take minutes, and as much free space as the thing that is being deleted.
        val target = ensureFolder(folderOf(to))
        synchronized(folders) {
            if (nameOf(to) in target.entries) throw AlreadyExistsException("There is already an object at $to.")
            val source = folder(folderOf(from), fresh = false) ?: throw FileNotFoundException(from)
            var current = if (source.id == target.id) node else move(node, source, target)
            try {
                current = rename(current, target, nameOf(to))
                if (current.name != nameOf(to)) throw AlreadyExistsException("There is already an object at $to.")
            } catch (error: Throwable) {
                // Back to where it was. This is someone's only copy, not one of ours to throw away.
                source.entries.remove(nameOf(from))
                current = rename(current, target, node.name)
                if (source.id != target.id) move(current, target, source)
                refresh()
                throw error
            }
            source.entries.remove(nameOf(from))
            target.entries[nameOf(to)] = current.copy(size = node.size, modified = node.modified)
        }
    }

    // ── the manifest ─────────────────────────────────────────────────────────

    /**
     * Replace the one file that must never be missing.
     *
     * Deleting the old one and renaming the new one leaves a moment without any, and an app that finds none offers to
     * make a new vault. So the new one is written over the old one in place, after a complete copy of it has been put
     * beside it. Cut off anywhere, there is a manifest: the old one, the new one, or a damaged one with the complete new
     * one next to it, from which [readManifest] finishes the job.
     */
    private fun replaceManifest(folder: Folder, data: ByteArray) {
        val old = synchronized(folders) { folder.entries.getValue(VaultManifest.MANIFEST_PATH) }
        val copy = tree.create(folder.id, tempName(VaultManifest.MANIFEST_PATH), isFolder = false)
        try {
            tree.write(copy.id) { it.write(data) }
        } catch (error: Throwable) {
            discard(copy.id)
            throw error
        }
        // From here on the copy stays until the manifest is known to be good.
        overwriteManifest(old, data)
        discard(copy.id)
        synchronized(folders) { folder.entries[old.name] = old.copy(size = data.size.toLong(), modified = System.currentTimeMillis()) }
    }

    private fun overwriteManifest(node: DocumentTree.Node, data: ByteArray) {
        tree.write(node.id) { it.write(data) }
        val kept = tree.read(node.id).use { it.readBytes() }
        if (!kept.contentEquals(data)) throw StorageException("The vault's manifest was not stored correctly. Try again.")
    }

    /** Read the manifest, and first finish a write of it that was cut off. */
    private fun readManifest(): ByteArray = synchronized(folders) {
        val top = relist("") ?: throw StorageGoneException(label)
        val node = top.entries[VaultManifest.MANIFEST_PATH] ?: throw FileNotFoundException(VaultManifest.MANIFEST_PATH)
        val data = tree.read(node.id).use { it.readBytes() }
        val copies = top.entries.values.filter { MANIFEST_COPY.matches(it.name) }.sortedByDescending { it.modified ?: 0 }
        if (copies.isEmpty()) return data

        if (isManifest(data)) {
            copies.forEach { discard(it.id) }
            return data
        }
        val whole = copies.firstNotNullOfOrNull { copy -> tree.read(copy.id).use { it.readBytes() }.takeIf(::isManifest) } ?: return data
        overwriteManifest(node, whole)
        copies.forEach { discard(it.id) }
        return whole
    }

    private fun isManifest(data: ByteArray): Boolean = try {
        VaultManifest.parse(String(data, Charsets.UTF_8))
        true
    } catch (_: DamagedManifestException) {
        false
    } catch (_: ObscuraException) {
        // From a newer version. Not ours to repair.
        true
    }

    // ── trying a place out ───────────────────────────────────────────────────

    /**
     * Make sure that this place can hold a vault, before one is put there. Some providers let an app make files and not
     * rename them, and that would show halfway through the first one.
     */
    fun tryOut() {
        val test = byteArrayOf(1, 2, 3)
        try {
            put(TEST_NAME, ByteArrayInputStream(test), test.size.toLong(), replace = true)
            if (!get(TEST_NAME).contentEquals(test)) throw StorageException("What was written is not what is there.")
            delete(TEST_NAME)
        } catch (error: StorageGoneException) {
            throw error
        } catch (error: ObscuraException) {
            throw StorageException("This place does not let Obscura do everything a vault needs. Choose another folder.", error)
        } catch (error: IOException) {
            throw StorageException("This place does not let Obscura do everything a vault needs. Choose another folder.", error)
        }
    }

    // ── what was left unfinished ─────────────────────────────────────────────

    /** Delete what writes that never ended have left behind. Only what was last touched before [before], in epoch milliseconds. */
    fun removeUnfinished(before: Long) = asking("") {
        fun clean(folder: String) {
            for (node in tree.children(folder)) {
                if (node.isFolder) clean(node.id)
                else if (UNFINISHED.matches(node.name) && !MANIFEST_COPY.matches(node.name) && (node.modified ?: 0) < before) discard(node.id)
            }
        }
        clean(tree.root()?.id ?: throw StorageGoneException(label))
        refresh()
    }

    private companion object {
        const val TEMP_SUFFIX = ".tmp"
        const val TEST_NAME = "obscura-test$TEMP_SUFFIX"
        const val COPY_BUFFER = 1 shl 18

        /** Longer names are cut without a word, and the longest object names come close to that. */
        const val LONGEST_NAME = 255

        val UNFINISHED = Regex(""".+\.tmp-[0-9a-f]{16}\.tmp""")
        val MANIFEST_COPY = Regex(Regex.escape(VaultManifest.MANIFEST_PATH) + """\.tmp-[0-9a-f]{16}\.tmp""")

        fun tempName(name: String): String {
            val tail = ".tmp-${ObscuraCrypto.toHex(ObscuraCrypto.randomBytes(8))}$TEMP_SUFFIX"
            return name.take(LONGEST_NAME - tail.length) + tail
        }
    }
}
