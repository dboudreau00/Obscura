package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.InputStream
import java.time.LocalDate
import java.time.ZoneId

/** The same questions as in the tests of the desktop app and of the web console, with the same answers. */
class VaultIndexTest {
    /** Objects with a date that the test sets. */
    private class Dated(private val inner: StorageBackend) : StorageBackend by inner {
        var today = 0L
        val dates = HashMap<String, Long?>()
        override fun put(path: String, data: ByteArray) = inner.put(path, data).also { dates[path] = today }
        override fun put(path: String, source: InputStream, length: Long, replace: Boolean) = inner.put(path, source, length, replace).also { dates[path] = today }
        override fun move(from: String, to: String) = inner.move(from, to).also { dates[to] = dates[from] }
        override fun listObjects(prefix: String) = inner.listObjects(prefix).map { it.copy(modified = dates[it.path]) }
    }

    private val dated = Dated(MemoryBackend())
    private val backend = HookedBackend(dated)
    private val vault = newVault(backend)

    private fun on(date: String, vararg paths: String) {
        dated.today = LocalDate.parse(date).atTime(12, 0).atZone(ZoneId.systemDefault()).toInstant().toEpochMilli()
        paths.forEach { vault.write(it, "x") }
    }

    private fun read(from: ObscuraVault = vault, next: () -> Unit = {}) = VaultIndex.read(from, next) { _, path -> path }

    private fun VaultIndex<String>.byMonth() = months.joinToString(" | ") { "${it.month}: ${it.files.joinToString()}" }

    @Test
    fun `the latest photos of the whole vault, without videos and without the trash`() {
        on("2026-03-01", "old.jpg", "Trip/deep/down/first.PNG")
        on("2026-05-01", "Camera Roll/2024/07/b.jpg", "Camera Roll/2024/07/a.jpg", "film.mp4", "letter.pdf", "drawing.svg")
        on("2026-06-01", "deleted.jpg")
        Trash.move(vault, "deleted.jpg")
        val seen = mutableListOf<String>()
        val index = VaultIndex.read(vault) { _, path -> path.also { seen += it } }
        assertEquals("Camera Roll/2024/07/b.jpg | Camera Roll/2024/07/a.jpg | old.jpg | Trip/deep/down/first.PNG", index.photos.joinToString(" | "))
        assertEquals("nobody looks into the trash for this", emptyList<String>(), seen.filter { it.startsWith(ObscuraVault.INTERNAL_FOLDER) })
    }

    @Test
    fun `by the month of the folder where it has one, and else by the day it was stored`() {
        on("2026-03-01", "old.jpg", "2026/13/no month.jpg", "x2025/07/no year.jpg")
        on("2026-05-01", "Camera Roll/2024/07/a.jpg", "Camera Roll/2025/01/b.mp4", "Album/2026/03/c.jpg", "1999/12/d.jpg", "letter.pdf")
        assertEquals(
            "2026-03: Album/2026/03/c.jpg, x2025/07/no year.jpg, old.jpg, 2026/13/no month.jpg | 2025-01: Camera Roll/2025/01/b.mp4 | " +
                "2024-07: Camera Roll/2024/07/a.jpg | 1999-12: 1999/12/d.jpg",
            read().byMonth(),
        )
        dated.dates.keys.toList().forEach { dated.dates[it] = null }
        assertEquals("without any date it comes last", "null: x2025/07/no year.jpg, old.jpg, 2026/13/no month.jpg", read().byMonth().substringAfterLast(" | "))
    }

    @Test
    fun `counts go all the way down`() {
        on("2026-03-01", "a.txt", "A/b.txt", "A/B/c.txt", "A/B/d.jpg", "AB/e.txt")
        vault.mkdirp("Empty")
        val index = read()
        assertEquals("3 2 1 0 0", listOf("A", "A/B", "AB", "Empty", "Nowhere").joinToString(" ") { "${index.countIn(it)}" })
        val less = index.without(listOf("A/B", "AB/e.txt"))
        assertEquals("what was deleted is gone at once", "1 0 0", listOf("A", "A/B", "AB").joinToString(" ") { "${less.countIn(it)}" })
        assertEquals(emptyList<String>(), less.photos)
        assertEquals("a name that only begins the same is another one", 1, index.without(listOf("A")).countIn("AB"))
    }

    @Test
    fun `one bad folder does not take the others away, and trouble with the storage is told`() {
        on("2026-03-01", "A/a.jpg", "B/b.jpg")
        val name = vault.listDetailed("").entries.first { it.name == "A" }
        val pointer = objectOf(backend, vault, "", "A")
        backend.put(pointer, backend.get(pointer).also { it[it.size - 1] = (it.last().toInt() xor 1).toByte() })
        assertEquals("a folder", true, name.isDirectory)
        assertEquals("B/b.jpg", read(reopen(backend)).photos.joinToString())
        backend.before = { operation, _ -> if (operation == "list") throw StorageException("no answer") }
        failsWith<StorageException>("the storage") { read() }
        backend.before = null
        vault.lock()
        failsWith<VaultLockedException>("a lock") { read() }
    }

    @Test
    fun `half of a vault is never taken for all of it, when it is locked on the way`() {
        on("2026-03-01", "A/a.jpg", "B/b.jpg", "C/c.jpg")
        var folders = 0
        failsWith<VaultLockedException>("locked at the third folder") { read { if (++folders == 3) vault.lock() } }
    }

    @Test
    fun `it can be ended at each folder`() {
        on("2026-03-01", "A/a.jpg", "B/b.jpg")
        var folders = 0
        failsWith<IllegalStateException>("ended") { read { check(++folders < 2) } }
        assertEquals(2, folders)
    }
}
