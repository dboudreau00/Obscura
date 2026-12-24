package dev.obscura.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.RandomAccessFile

/** What a folder on a disk does that memory does not: it goes away, it is shared, it has a root. */
class FolderBackendTest {

    @Test
    fun `lists at any depth and without unfinished files`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        backend.put("d/AA/deep/one.obs", "1".toByteArray())
        backend.put("d/AA/same.obs", "2".toByteArray())
        backend.put("top.json", "3".toByteArray())
        File(folder, "d/AA/.tmp-0011.tmp").writeText("half")
        File(folder, "d/AA/old.obs.tmp").writeText("half")
        assertEquals(listOf("d/AA/deep/one.obs", "d/AA/same.obs", "top.json"), backend.list(""))
        assertEquals(listOf("d/AA/deep/one.obs"), backend.list("d/AA/deep/"))
        assertEquals(listOf("d/AA/same.obs"), backend.list("d/AA/sa"))
        assertEquals(emptyList<String>(), backend.list("d/ZZ/"))
        assertEquals(listOf(1L), backend.listObjects("d/AA/deep/").map { it.size })
        assertNull(backend.stat("d/AA"))
        failsWith<NotFoundException>("a folder is not an object") { backend.get("d/AA") }
        failsWith<StorageException>("outside") { backend.put("../escaped.obs", ByteArray(0)) }
        failsWith<AlreadyExistsException>("a move does not replace") { backend.move("top.json", "d/AA/same.obs") }
        backend.move("top.json", "e/moved.json")
        assertEquals("3", String(backend.get("e/moved.json")))
        backend.delete("d/QQ/never.obs")
    }

    @Test
    fun `many writers of one object do not disturb each other`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        together(20) { i -> repeat(10) { backend.put("d/AA/same.obs", ByteArray(1000 + i)) } }
        assertEquals(1, backend.list("").size)
        assertEquals(emptyList<String>(), folder.leftovers())
    }

    @Test
    fun `a vault can live at the root of a drive`() = withFolder { folder ->
        FileSystemBackend(folder).put("d/AA/one.obs", "1".toByteArray())
        var root = folder.canonicalFile
        while (root.parentFile != null) root = root.parentFile
        val backend = FileSystemBackend(root)
        assertNull(backend.stat("vault-that-is-not-there.json"))
        val inside = folder.canonicalPath.removePrefix(root.path).replace(File.separatorChar, '/')
        assertArrayEquals("1".toByteArray(), backend.get("$inside/d/AA/one.obs"))
        assertEquals(listOf("$inside/d/AA/one.obs"), backend.list("$inside/d/"))
    }

    @Test
    fun `a file that is busy for a moment is replaced all the same`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        backend.put("d/AA/same.obs", "before".toByteArray())
        // Windows refuses to replace a file while a scanner or a sync tool has it open. Elsewhere this just passes.
        val holder = RandomAccessFile(File(folder, "d/AA/same.obs"), "r")
        val release = kotlin.concurrent.thread {
            Thread.sleep(150)
            holder.close()
        }
        backend.put("d/AA/same.obs", "after".toByteArray())
        release.join()
        assertEquals("after", String(backend.get("d/AA/same.obs")))
    }

    @Test
    fun `a vault folder that has gone is reported and not made again`() = withFolder { folder ->
        val home = File(folder, "home")
        val away = File(folder, "away")
        failsWith<StorageGoneException>("opening") { FileSystemBackend(home) }
        val backend = FileSystemBackend(home, create = true)
        val vault = newVault(backend)
        vault.write("Photos/a.jpg", "a")
        assertEquals(true, home.renameTo(away))
        failsWith<StorageGoneException>("list") { vault.list() }
        failsWith<StorageGoneException>("list a folder") { vault.list("Photos") }
        failsWith<StorageGoneException>("write") { vault.write("new.txt", "x") }
        failsWith<StorageGoneException>("trash") { Trash.move(vault, "Photos/a.jpg") }
        failsWith<StorageGoneException>("export") { VaultExporter.export(vault, ByteArrayOutputStream()) }
        failsWith<StorageGoneException>("exists") { vault.exists("Photos/a.jpg") }
        failsWith<StorageGoneException>("put") { backend.put("d/x.obs", ByteArray(1)) }
        failsWith<StorageGoneException>("get") { backend.get("d/x.obs") }
        failsWith<StorageGoneException>("open") { backend.open("d/x.obs") }
        failsWith<StorageGoneException>("list all") { backend.list("") }
        failsWith<StorageGoneException>("stat") { backend.stat("d/x.obs") }
        failsWith<StorageGoneException>("delete") { backend.delete("d/x.obs") }
        failsWith<StorageGoneException>("move") { backend.move("d/x.obs", "d/y.obs") }
        assertFalse(home.exists())
        assertEquals(true, away.renameTo(home))
        assertEquals("a.jpg", vault.names("Photos"))

        // Or it is still there and empty.
        assertEquals(true, home.renameTo(away))
        home.mkdir()
        failsWith<ManifestMissingException>("write into an emptied folder") { vault.write("new.txt", "x") }
        failsWith<ManifestMissingException>("list an emptied folder") { vault.list() }
        assertEquals(0, home.list()!!.size)
    }

    @Test
    fun `what a killed app left behind is cleared away, and nothing else`() = withFolder { folder ->
        val backend = FileSystemBackend(folder)
        newVault(backend).write("a.txt", "a")
        val objects = backend.list("")
        fun leave(name: String, at: Long) = java.io.File(folder, "d/$name").apply { writeText("half of a video"); setLastModified(at) }
        val old = leave(".tmp-0123456789abcdef.tmp", 1_000_000)
        val fresh = leave(".tmp-fedcba9876543210.tmp", 9_000_000)
        val foreign = leave("~syncthing~a.obs.tmp", 1_000_000)
        backend.removeUnfinished(before = 5_000_000)
        assertEquals(listOf(false, true, true), listOf(old, fresh, foreign).map { it.exists() })
        assertEquals(objects, backend.list(""))
        assertEquals("a", reopen(backend).text("a.txt"))
    }
}
