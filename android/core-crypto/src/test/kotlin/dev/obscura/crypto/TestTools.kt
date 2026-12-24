package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.nio.file.Files
import java.security.MessageDigest
import java.util.concurrent.CyclicBarrier
import java.util.concurrent.ThreadLocalRandom
import kotlin.concurrent.thread

internal const val PASSWORD = "correct horse"

/** Test-cost Argon2: 64 MiB per call is not a test. */
internal val FAST = ObscuraVault.Argon2Profile(64, 1, 1)

internal fun newVault(backend: StorageBackend): ObscuraVault = ObscuraVault.create(backend, PASSWORD, FAST).vault

internal fun reopen(backend: StorageBackend, password: String = PASSWORD): ObscuraVault =
    ObscuraVault.unlockWithPassword(backend, password) ?: error("\"$password\" does not open the vault")

internal fun ObscuraVault.text(path: String): String = String(readFile(path), Charsets.UTF_8)

internal fun ObscuraVault.write(path: String, text: String, ifExists: IfExists = IfExists.FAIL): String =
    writeFile(path, text.toByteArray(), ifExists)

internal fun ObscuraVault.names(path: String = ""): String = list(path).joinToString(" | ") { it.name }

/** Every object and its content, to show that a refused operation changed nothing. */
internal fun snapshot(backend: StorageBackend): String = backend.list("").joinToString("\n") {
    "$it ${ObscuraCrypto.toHex(MessageDigest.getInstance("SHA-256").digest(backend.get(it)))}"
}

/** The object that holds an entry, found by its stored name. */
internal fun objectOf(backend: StorageBackend, vault: ObscuraVault, folder: String, name: String): String {
    val stored = vault.list(folder).first { it.name == name }.storedName
    return backend.list("d/").single { it.endsWith("/$stored") }
}

/** The block fails with this type of error, and with [saying] in its message if given. */
internal inline fun <reified T : Throwable> failsWith(what: String, saying: String = "", block: () -> Unit) {
    try {
        block()
    } catch (error: Throwable) {
        if (error is T && saying in error.message.orEmpty()) return
        throw AssertionError("$what: expected ${T::class.simpleName} saying \"$saying\", got $error", error)
    }
    fail("$what: expected ${T::class.simpleName}, and nothing was thrown")
}

/** Run [act] on [count] threads that all start at the same moment. Anything one of them throws fails the test. */
internal fun together(count: Int, act: (Int) -> Unit) {
    val gate = CyclicBarrier(count)
    val problems = java.util.concurrent.ConcurrentLinkedQueue<Throwable>()
    List(count) { i ->
        thread {
            try {
                gate.await()
                act(i)
            } catch (error: Throwable) {
                problems += error
            }
        }
    }.forEach { it.join() }
    problems.firstOrNull()?.let { throw AssertionError("${problems.size} of $count threads failed, the first with $it", it) }
}

/**
 * A backend that lets a test step in before each operation: to fail it, to lock the vault, or to let "another
 * device" act at exactly the wrong moment. Races that need two machines happen here on one thread.
 */
internal class HookedBackend(val inner: StorageBackend) : StorageBackend {
    /** Called with the operation ("put", "get", "list", "delete", "stat", "move") and the path. */
    var before: ((String, String) -> Unit)? = null
    private var inHook = false

    private fun <T> hooked(operation: String, path: String, act: () -> T): T {
        val hook = before
        // What the hook does itself is not hooked.
        if (hook != null && !inHook) {
            inHook = true
            try {
                hook(operation, path)
            } finally {
                inHook = false
            }
        }
        return act()
    }

    override val kind get() = inner.kind
    override val isPrivate get() = inner.isPrivate
    override fun put(path: String, data: ByteArray) = hooked("put", path) { inner.put(path, data) }
    override fun put(path: String, source: InputStream, length: Long, replace: Boolean) =
        hooked("put", path) { inner.put(path, source, length, replace) }
    override fun get(path: String, range: LongRange?) = hooked("get", path) { inner.get(path, range) }
    override fun open(path: String) = hooked("get", path) { inner.open(path) }
    override fun list(prefix: String) = hooked("list", prefix) { inner.list(prefix) }
    override fun listObjects(prefix: String) = hooked("list", prefix) { inner.listObjects(prefix) }
    override fun delete(path: String) = hooked("delete", path) { inner.delete(path) }
    override fun stat(path: String) = hooked("stat", path) { inner.stat(path) }
    override fun move(from: String, to: String) = hooked("move", from) { inner.move(from, to) }
}

/**
 * A store across a network: every call takes a moment, never the same one, and "only if it is not there" is a
 * question followed by a write, not one step.
 */
internal class SlowBackend : StorageBackend {
    private val inner = MemoryBackend()

    private fun <T> later(act: () -> T): T {
        Thread.sleep(ThreadLocalRandom.current().nextLong(6))
        return act()
    }

    override val kind = "slow"
    override fun put(path: String, data: ByteArray) = later { inner.put(path, data) }
    override fun get(path: String, range: LongRange?) = later { inner.get(path, range) }
    override fun list(prefix: String) = later { inner.list(prefix) }
    override fun delete(path: String) = later { inner.delete(path) }
    override fun stat(path: String) = later { inner.stat(path) }
}

internal fun patternAt(index: Long): Byte = (index * 31 + 7).toByte()

/** A source of any size that costs no memory, with a callback on every read. */
internal class PatternInput(private val length: Long, private val onRead: (Long) -> Unit = {}) : InputStream() {
    private var at = 0L

    override fun read(): Int {
        onRead(at)
        return if (at >= length) -1 else patternAt(at++).toInt() and 0xff
    }

    override fun read(b: ByteArray, off: Int, len: Int): Int {
        onRead(at)
        if (at >= length) return -1
        val take = minOf(len.toLong(), length - at).toInt()
        for (i in 0 until take) b[off + i] = patternAt(at + i)
        at += take
        return take
    }
}

/** Checks that what arrives is [PatternInput]'s content, without keeping it. */
internal class PatternOutput(private val onWrite: (Long) -> Unit = {}) : OutputStream() {
    var written = 0L
        private set
    var matches = true
        private set

    override fun write(b: Int) = write(byteArrayOf(b.toByte()))

    override fun write(b: ByteArray, off: Int, len: Int) {
        onWrite(written)
        for (i in 0 until len) if (b[off + i] != patternAt(written + i)) matches = false
        written += len
    }

    fun assertIs(what: String, size: Long) {
        assertEquals("$what: size", size, written)
        assertTrue("$what: content", matches)
    }
}

/** Run a test with a folder of its own, removed afterwards. */
internal fun withFolder(act: (File) -> Unit) {
    val folder = Files.createTempDirectory("obscura-test").toFile()
    try {
        act(folder)
    } finally {
        folder.deleteRecursively()
    }
}

internal fun File.leftovers(): List<String> = walkTopDown().filter { it.name.endsWith(".tmp") }.map { it.name }.toList()
