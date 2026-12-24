package dev.obscura.crypto

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.FileNotFoundException
import java.io.InputStream
import java.io.OutputStream

/** The app was ended right here. Not an exception: nothing in the code under test may catch it and tidy up. */
internal class Killed : Error()

/**
 * A folder behind Android's storage access framework, with the quirks that were seen on a phone:
 *
 *  - a taken name gets a number, for new documents and for renamed ones, and nothing is ever replaced
 *  - the volume does not tell capital letters from small ones
 *  - names over 255 characters are cut without a word
 *  - ids are paths, so they change with the name, and an old one leads nowhere. Other providers have [numbers], and a
 *    new file under an old name is another document there
 *  - writing empties the document first
 *  - Android 9 [lies]: it renames and moves, and then reports that the old document is missing
 */
internal class FakeTree private constructor(private val top: Doc, private val numbers: Boolean, private val lies: Boolean) : DocumentTree {
    constructor(numbers: Boolean = false, lies: Boolean = false) : this(Doc("Vault", isFolder = true, parent = null), numbers, lies)

    private class Doc(var name: String, val isFolder: Boolean, var parent: Doc?, val number: String = "#${counter++}") {
        var bytes = ByteArray(0)
        var modified = 0L
        val children = ArrayList<Doc>()
        val path: String get() = parent?.let { "${it.path}/$name" } ?: name
        fun copy(into: Doc?): Doc = Doc(name, isFolder, into, number).also { twin ->
            twin.bytes = bytes
            twin.modified = modified
            children.mapTo(twin.children) { it.copy(twin) }
        }
    }

    /** The folder was deleted, or the leave to use it was taken back. */
    var isGone = false
    var isForbidden = false

    /** How often each call was made. */
    val calls = LinkedHashMap<String, Int>()

    /** Before each call: its name and the document. */
    var before: (String, String) -> Unit = { _, _ -> }

    /** End the app after so many bytes of the next write. */
    var cutAfter = -1
    private var isDead = false

    /**
     * End the app right here. Every later call fails too, until [revive]: an app that is gone does not tidy up after
     * itself, and a test in which it does proves nothing.
     */
    fun kill(): Nothing {
        isDead = true
        throw Killed()
    }

    /** The app is started again. */
    fun revive() {
        isDead = false
        cutAfter = -1
        before = { _, _ -> }
    }

    private var clock = 1_000L

    /** The same folder as another moment in time, to try something else with it. */
    fun copy(): FakeTree = FakeTree(top.copy(null), numbers, lies).also { it.clock = clock }

    private fun step(call: String, id: String) {
        if (isDead) throw Killed()
        before(call, id)
        calls.merge(call, 1, Int::plus)
        if (isForbidden) throw SecurityException("Permission Denial")
    }

    private fun Doc.node() = DocumentTree.Node(if (numbers) number else path, name, isFolder, bytes.size.toLong(), modified)

    private fun locate(id: String): Doc {
        if (isGone) throw FileNotFoundException(id)
        if (numbers) {
            fun search(doc: Doc): Doc? = if (doc.number == id) doc else doc.children.firstNotNullOfOrNull(::search)
            return search(top) ?: throw FileNotFoundException("Missing file for $id")
        }
        var doc = top
        for (name in id.split('/').drop(1)) doc = doc.children.firstOrNull { it.name == name } ?: throw FileNotFoundException("Missing file for $id")
        return doc
    }

    private fun Doc.freeName(wanted: String): String {
        val cut = wanted.take(255)
        fun taken(name: String) = children.any { it.name.equals(name, ignoreCase = true) }
        if (!taken(cut)) return cut
        val dot = cut.lastIndexOf('.').takeIf { it > 0 } ?: cut.length
        return generateSequence(1) { it + 1 }.map { "${cut.take(dot)} ($it)${cut.drop(dot)}" }.first { !taken(it) }
    }

    override fun root(): DocumentTree.Node? {
        step("root", "")
        return if (isGone) null else top.node()
    }

    override fun find(id: String): DocumentTree.Node? {
        step("find", id)
        return try {
            locate(id).node()
        } catch (_: FileNotFoundException) {
            null
        }
    }

    override fun children(folder: String): List<DocumentTree.Node> {
        step("children", folder)
        return locate(folder).children.map { it.node() }
    }

    override fun create(folder: String, name: String, isFolder: Boolean): DocumentTree.Node {
        step("create", "$folder/$name")
        val parent = locate(folder)
        return Doc(parent.freeName(name), isFolder, parent).also { it.modified = clock++; parent.children += it }.node()
    }

    private fun Doc.afterwards(before: String) = if (lies) throw FileNotFoundException("Missing file for $before") else node()

    override fun rename(id: String, name: String): DocumentTree.Node {
        step("rename", id)
        val doc = locate(id)
        val parent = doc.parent!!
        parent.children -= doc
        doc.name = parent.freeName(name)
        parent.children += doc
        return doc.afterwards(id)
    }

    override fun move(id: String, from: String, to: String): DocumentTree.Node {
        step("move", id)
        val doc = locate(id)
        val target = locate(to)
        check(target.children.none { it.name == doc.name }) { "Already exists" }
        doc.parent!!.children -= doc
        doc.parent = target
        target.children += doc
        return doc.afterwards(id)
    }

    override fun delete(id: String) {
        step("delete", id)
        val doc = locate(id)
        doc.parent!!.children -= doc
    }

    override fun read(id: String, from: Long): InputStream {
        step("read", id)
        return ByteArrayInputStream(locate(id).bytes).also { it.skip(from) }
    }

    override fun write(id: String, act: (OutputStream) -> Unit) {
        step("write", id)
        val doc = locate(id)
        doc.bytes = ByteArray(0)
        doc.modified = clock++
        val out = object : ByteArrayOutputStream() {
            override fun write(b: ByteArray, off: Int, len: Int) {
                if (cutAfter in 0..<(size() + len)) {
                    super.write(b, off, cutAfter - size())
                    doc.bytes = toByteArray()
                    kill()
                }
                super.write(b, off, len)
            }
        }
        act(out)
        doc.bytes = out.toByteArray()
    }

    /** Names of everything in it, folders too, to look for what should not be there. */
    fun names(): List<String> {
        fun walk(doc: Doc): List<String> = doc.children.flatMap { listOf(it.name) + walk(it) }
        return walk(top)
    }

    private companion object {
        var counter = 0
    }

    /** Put a file in without the backend knowing, as a sync tool does. */
    fun drop(path: String, content: ByteArray) {
        var doc = top
        val names = path.split('/')
        for (name in names.dropLast(1)) doc = doc.children.firstOrNull { it.name == name } ?: Doc(name, true, doc).also { doc.children += it }
        doc.children += Doc(names.last(), false, doc).also { it.bytes = content }
    }
}
