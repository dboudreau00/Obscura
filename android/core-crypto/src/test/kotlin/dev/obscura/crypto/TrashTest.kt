package dev.obscura.crypto

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

/** Deleting, and taking it back (spec section 7.6). */
class TrashTest {
    private val folder = ".obscura/trash"

    private fun paths(vault: ObscuraVault) = Trash.list(vault).map { it.originalPath ?: "?" }

    @Test
    fun `a deleted file comes back to where it was`() {
        val vault = newVault(MemoryBackend())
        assertEquals(emptyList<String>(), paths(vault))
        vault.write("Photos/a.jpg", "photo a")
        val item = Trash.move(vault, "/Photos/a.jpg")
        assertFalse(vault.exists("Photos/a.jpg"))
        assertEquals(listOf("Photos/a.jpg"), paths(vault))
        assertEquals(7L, Trash.list(vault).single().size)

        // The record is a contract with the other clients: names, types and place.
        assertTrue(Regex("trs_[A-Za-z0-9_-]{16}").matches(item.id))
        assertEquals("${item.id} | ${item.id}.json", vault.names(folder))
        val record = ObscuraJson.parseObject(vault.text("$folder/${item.id}.json"))
        assertEquals(listOf("version", "id", "originalPath", "size", "deletedAt"), record.keys.toList())
        assertEquals(listOf<Any?>(1L, item.id, "Photos/a.jpg", 7L), record.values.take(4))

        assertEquals("Photos/a.jpg", Trash.restore(vault, item.id))
        assertEquals("photo a", vault.text("Photos/a.jpg"))
        assertEquals("", vault.names(folder))
        failsWith<NotFoundException>("twice") { Trash.restore(vault, item.id) }
        failsWith<NotFoundException>("missing") { Trash.move(vault, "nope.txt") }
        failsWith<ObscuraException>("the trash itself") { Trash.move(vault, "$folder/x") }
        assertEquals("", vault.names(folder))
    }

    @Test
    fun `restoring never replaces a file`() {
        val vault = newVault(MemoryBackend())
        vault.write("Doc/v.txt", "one")
        val one = Trash.move(vault, "Doc/v.txt")
        vault.write("Doc/v.txt", "two")
        val two = Trash.move(vault, "Doc/v.txt")
        vault.write("Doc/v.txt", "three")
        assertEquals("Doc/v (2).txt", Trash.restore(vault, one.id))
        assertEquals("Doc/v (3).txt", Trash.restore(vault, two.id))
        assertEquals(listOf("three", "one", "two"), listOf("v.txt", "v (2).txt", "v (3).txt").map { vault.text("Doc/$it") })
    }

    @Test
    fun `deletes at once are all listed, newest first, and can be emptied`() {
        val vault = newVault(MemoryBackend())
        repeat(20) { vault.write("Many/$it.txt", "$it") }
        together(20) { Trash.move(vault, "Many/$it.txt") }
        val items = Trash.list(vault)
        assertEquals((0 until 20).map { "Many/$it.txt" }.toSet(), items.map { it.originalPath }.toSet())
        assertEquals(items.map { it.deletedAt }.sortedByDescending { it }, items.map { it.deletedAt })
        assertEquals(emptyList<Failure>(), Trash.empty(vault))
        assertEquals("", vault.names(folder))
    }

    @Test
    fun `half a delete is harmless from either side`() {
        val vault = newVault(MemoryBackend())
        vault.write("$folder/trs_onlyrecord.json", """{"version":1,"id":"trs_onlyrecord","originalPath":"a.txt","size":1,"deletedAt":"2026-12-23T15:04:05.000Z"}""")
        vault.write("$folder/trs_onlyfile", "orphan")
        vault.write("$folder/trs_badrecord", "orphan 2")
        vault.write("$folder/trs_badrecord.json", "{ not json")
        assertEquals(
            listOf(TrashItem("trs_badrecord", null, 8, null), TrashItem("trs_onlyfile", null, 6, null)),
            Trash.list(vault),
        )
        assertEquals("Recovered/trs_onlyfile", Trash.restore(vault, "trs_onlyfile"))
        assertEquals("orphan", vault.text("Recovered/trs_onlyfile"))
    }

    @Test
    fun `the index of version 0_5 is read and never written`() {
        val vault = newVault(MemoryBackend())
        vault.write("$folder/trs_old1", "old 1")
        vault.write("$folder/trs_old2", "old 2")
        vault.write(
            "$folder/index.json",
            """{"version":1,"entries":[
                {"id":"trs_old1","originalPath":"Old/1.txt","size":5,"deletedAt":"2026-08-01T10:00:00.000Z"},
                {"id":"trs_old2","originalPath":"Old/2.txt","size":5,"deletedAt":"2026-08-02T10:00:00.000Z"},
                {"id":"trs_gone","originalPath":"Old/3.txt","size":5,"deletedAt":"2026-08-03T10:00:00.000Z"}, 7]}""",
        )
        val index = vault.readFile("$folder/index.json")
        vault.write("new.txt", "new")
        Trash.move(vault, "new.txt")
        assertEquals(listOf("new.txt", "Old/2.txt", "Old/1.txt"), paths(vault))
        assertEquals("Old/2.txt", Trash.restore(vault, "trs_old2"))
        Trash.purge(vault, "trs_old1")
        assertEquals(listOf("new.txt"), paths(vault))
        assertArrayEquals(index, vault.readFile("$folder/index.json"))
    }

    @Test
    fun `a record cannot send a file somewhere strange`() {
        val vault = newVault(MemoryBackend())
        for ((id, path) in mapOf("trs_h1" to "../../up.txt", "trs_h2" to ".obscura/trash/index.json", "trs_h3" to "a\\\\b.txt", "trs_h4" to "")) {
            vault.write("$folder/$id", "x")
            vault.write("$folder/$id.json", """{"version":1,"id":"$id","originalPath":"$path","size":1,"deletedAt":"2026-12-23T15:04:05.000Z"}""")
            assertEquals("Recovered/$id", Trash.restore(vault, id))
        }
    }

    @Test
    fun `storage trouble loses nothing and does not look like an empty trash`() {
        val hooked = HookedBackend(MemoryBackend())
        val vault = newVault(hooked)
        for (name in listOf("x.txt", "y.txt", "z.txt")) vault.write(name, name)
        val x = Trash.move(vault, "x.txt")
        val y = Trash.move(vault, "y.txt")
        val record = objectOf(hooked.inner, reopen(hooked.inner), folder, "${x.id}.json")

        hooked.before = { operation, _ -> if (operation == "list") throw IOException("503") }
        failsWith<IOException>("listing") { Trash.list(vault) }
        hooked.before = { operation, path -> if (operation == "get" && path == record) throw IOException("503") }
        failsWith<IOException>("one record") { Trash.list(vault) }
        hooked.before = { operation, _ -> if (operation == "move") throw IOException("503") }
        failsWith<IOException>("a delete") { Trash.move(vault, "z.txt") }
        hooked.before = null
        assertTrue(vault.exists("z.txt"))
        assertEquals(4, vault.list(folder).size)

        val stubborn = objectOf(hooked.inner, vault, folder, x.id)
        hooked.before = { operation, path -> if (operation == "delete" && path == stubborn) throw IOException("in use") }
        failsWith<IOException>("a purge") { Trash.purge(vault, x.id) }
        assertEquals(listOf(Failure("x.txt", "in use")), Trash.empty(vault))
        hooked.before = null
        assertEquals(listOf("x.txt"), paths(vault))
        assertFalse(vault.exists("$folder/${y.id}"))

        // A damaged file must be possible to get rid of.
        val bad = objectOf(hooked.inner, vault, "", "z.txt")
        hooked.inner.put(bad, hooked.inner.get(bad).copyOf(50))
        Trash.move(vault, "z.txt")
        assertEquals(listOf("z.txt", "x.txt"), paths(vault))
    }
}
