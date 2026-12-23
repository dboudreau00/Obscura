package dev.obscura.app.vault

import android.content.Context
import android.database.Cursor
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.system.ErrnoException
import android.system.Os
import dev.obscura.crypto.DocumentTree
import dev.obscura.crypto.DocumentTree.Node
import dev.obscura.crypto.StorageException
import java.io.FileNotFoundException
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream

/**
 * A folder that was picked in the system's dialog, straight through [DocumentsContract].
 *
 * Not through `DocumentFile`, which looks nicer and asks for every name in a folder to find one of them: 2.4 seconds
 * for each look among a thousand files.
 */
class PickedFolder(context: Context, private val tree: Uri) : DocumentTree {
    private val resolver = context.contentResolver

    private fun uri(id: String): Uri = DocumentsContract.buildDocumentUriUsingTree(tree, id)

    /** Providers report a missing document in their own ways. This makes one of them. */
    private inline fun <T> asking(act: () -> T): T = try {
        act()
    } catch (error: IllegalArgumentException) {
        // "Failed to determine if … is child of …: java.io.FileNotFoundException: Missing file for …"
        if ("FileNotFound" in error.message.orEmpty() || "Missing file" in error.message.orEmpty()) throw FileNotFoundException(error.message)
        throw IOException(error.message, error)
    } catch (error: IllegalStateException) {
        throw IOException(error.message, error)
    } catch (error: UnsupportedOperationException) {
        throw StorageException("This place does not let Obscura do everything a vault needs. Choose another folder.", error)
    }

    private fun query(uri: Uri): List<Node>? = asking {
        resolver.query(uri, COLUMNS, null, null, null)?.use { rows -> buildList(rows.count) { while (rows.moveToNext()) add(rows.node()) } }
    }

    private fun Cursor.node() = Node(
        id = getString(0),
        name = getString(1).orEmpty(),
        isFolder = getString(2) == Document.MIME_TYPE_DIR,
        size = if (isNull(3)) 0 else getLong(3),
        modified = if (isNull(4)) null else getLong(4),
    )

    override fun root(): Node? = find(DocumentsContract.getTreeDocumentId(tree))

    override fun find(id: String): Node? = try {
        query(uri(id))?.firstOrNull()
    } catch (_: FileNotFoundException) {
        null
    }

    override fun children(folder: String): List<Node> =
        query(DocumentsContract.buildChildDocumentsUriUsingTree(tree, folder)) ?: throw FileNotFoundException(folder)

    /** The document as it is now. The address that comes back says nothing about the name it got. */
    private fun result(uri: Uri?): Node =
        uri?.let { find(DocumentsContract.getDocumentId(it)) } ?: throw IOException("The storage did not make the file.")

    override fun create(folder: String, name: String, isFolder: Boolean): Node = asking {
        // With any other type the provider adds an extension of its own, and x.obs becomes x.obs.txt.
        val type = if (isFolder) Document.MIME_TYPE_DIR else "application/octet-stream"
        result(DocumentsContract.createDocument(resolver, uri(folder), type, name))
    }

    override fun rename(id: String, name: String): Node = asking { result(DocumentsContract.renameDocument(resolver, uri(id), name)) }

    override fun move(id: String, from: String, to: String): Node =
        asking { result(DocumentsContract.moveDocument(resolver, uri(id), uri(from), uri(to))) }

    override fun delete(id: String) {
        asking { if (!DocumentsContract.deleteDocument(resolver, uri(id))) throw IOException("The storage did not delete the file.") }
    }

    private fun open(id: String, mode: String): ParcelFileDescriptor =
        asking { resolver.openFileDescriptor(uri(id), mode) } ?: throw FileNotFoundException(id)

    override fun read(id: String, from: Long): InputStream {
        val stream = ParcelFileDescriptor.AutoCloseInputStream(open(id, "r"))
        try {
            if (from > 0) {
                try {
                    stream.channel.position(from)
                } catch (_: IOException) {
                    // A pipe, from a provider without files of its own. Everything before has to go past.
                    var left = from
                    while (left > 0) left -= stream.skip(left).also { if (it <= 0) throw IOException("The file ends too early.") }
                }
            }
            return stream
        } catch (error: Throwable) {
            stream.close()
            throw error
        }
    }

    override fun write(id: String, act: (OutputStream) -> Unit) {
        // "w" alone leaves the end of a longer old content standing.
        open(id, "wt").use { file ->
            FileOutputStream(file.fileDescriptor).let {
                act(it)
                it.flush()
            }
            try {
                Os.fsync(file.fileDescriptor)
            } catch (_: ErrnoException) {
                // Again a pipe. Its provider does what it can.
            }
            file.checkError()
        }
    }

    /**
     * Make sure that this place can hold a vault, before one is put there: some providers let an app make files and not
     * rename them, and that would show halfway through the first one.
     */
    fun tryOut() {
        val root = root() ?: throw FileNotFoundException("$tree")
        val first = create(root.id, "obscura-test.tmp", isFolder = false)
        var current = first
        try {
            write(first.id) { it.write(TEST) }
            current = rename(first.id, "obscura-test-2.tmp")
            if (!read(current.id).use { it.readBytes() }.contentEquals(TEST)) throw IOException("What was written is not what is there.")
        } catch (error: IOException) {
            throw StorageException("This place does not let Obscura do everything a vault needs. Choose another folder.", error)
        } finally {
            delete(current.id)
        }
    }

    companion object {
        /**
         * Whether [document] lies in the picked folder. Known only where the two come from the same provider and that
         * one names documents by their path, which is the case for the phone's own storage.
         */
        fun contains(tree: Uri, document: Uri): Boolean {
            if (tree.authority != document.authority || !DocumentsContract.isTreeUri(tree)) return false
            val folder = DocumentsContract.getTreeDocumentId(tree)
            return DocumentsContract.getDocumentId(document).startsWith(if (folder.endsWith(':')) folder else "$folder/")
        }

        private val COLUMNS = arrayOf(
            Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_MIME_TYPE, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED,
        )
        private val TEST = byteArrayOf(1, 2, 3)

        /** What to call the folder in the app: its path where the provider has one, such as `Documents/Obscura`. */
        fun nameOf(context: Context, tree: Uri): String {
            val id = DocumentsContract.getTreeDocumentId(tree)
            if (tree.authority == "com.android.externalstorage.documents") return id.substringAfter(':').ifEmpty { id }
            return PickedFolder(context, tree).root()?.name ?: id
        }
    }
}
