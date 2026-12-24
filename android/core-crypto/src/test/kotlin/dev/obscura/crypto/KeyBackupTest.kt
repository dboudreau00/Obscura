package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/** The file that opens a vault again after its manifest is lost. */
class KeyBackupTest {
    private val memory = MemoryBackend()
    private val created = ObscuraVault.create(memory, PASSWORD, FAST).also { it.vault.write("a.txt", "precious") }
    private val vault = created.vault
    private val plain = VaultExporter.keyBackup(vault)
    private val byPassphrase = VaultExporter.sealedKeyBackup(vault, passphrase = "seal \u00BD", profile = FAST)
    private val byPhrase = VaultExporter.sealedKeyBackup(vault, recoverySecret = created.recoveryCode)

    /** The vault's files with another manifest, or with none. */
    private fun with(manifest: String?): MemoryBackend = MemoryBackend().also { copy ->
        memory.list("d/").forEach { copy.put(it, memory.get(it)) }
        if (manifest != null) copy.put(VaultManifest.MANIFEST_PATH, manifest.toByteArray())
    }

    private fun stored() = String(memory.get(VaultManifest.MANIFEST_PATH), Charsets.UTF_8)

    @Test
    fun `every kind of backup restores the vault`() {
        assertEquals(VaultExporter.Protection.NONE, VaultExporter.protectionOf(plain))
        assertEquals(VaultExporter.Protection.PASSPHRASE, VaultExporter.protectionOf(byPassphrase))
        assertEquals(VaultExporter.Protection.RECOVERY_PHRASE, VaultExporter.protectionOf(byPhrase))
        for (manifest in listOf(
            VaultExporter.openKeyBackup(plain),
            VaultExporter.openKeyBackup(byPassphrase, passphrase = "seal \u00BD"),
            VaultExporter.openKeyBackup(byPhrase, recoverySecret = created.recoveryCode),
        )) {
            val lost = with(null)
            assertNull(ObscuraVault.restoreWithPassword(lost, manifest, "wrong"))
            assertNull(lost.stat(VaultManifest.MANIFEST_PATH))
            assertEquals("precious", ObscuraVault.restoreWithPassword(lost, manifest, PASSWORD)!!.text("a.txt"))
            assertEquals("precious", reopen(lost).text("a.txt"))
        }
        assertEquals(
            "precious",
            ObscuraVault.restoreWithRecovery(with("{ damaged"), VaultExporter.openKeyBackup(plain), created.recoveryCode)!!.text("a.txt"),
        )
    }

    @Test
    fun `a backup is never restored onto the wrong files`() {
        val other = MemoryBackend().also { newVault(it).write("b.txt", "b") }
        val theirs = VaultExporter.openKeyBackup(VaultExporter.keyBackup(reopen(other)))
        val both = with(stored()).also { mixed -> other.list("d/").forEach { mixed.put(it, other.get(it)) } }
        for ((name, target) in mapOf(
            "another vault's files" to with(null),
            "another vault that works" to with(stored()),
            "another vault that works, with files of both" to both,
            "a folder without any files" to MemoryBackend(),
        )) {
            val before = snapshot(target)
            failsWith<ObscuraException>(name, "Nothing was changed") { ObscuraVault.restoreWithPassword(target, theirs, PASSWORD) }
            assertEquals(name, before, snapshot(target))
        }
        failsWith<NewerVersionException>("over a newer manifest") {
            ObscuraVault.restoreWithPassword(with(stored().replace("\"version\": 1", "\"version\": 2")), VaultExporter.openKeyBackup(plain), PASSWORD)
        }
    }

    @Test
    fun `what does not open says so in our own words`() {
        failsWith<ObscuraException>("wrong passphrase", "does not open this key backup") { VaultExporter.openKeyBackup(byPassphrase, passphrase = "nope") }
        failsWith<ObscuraException>("no passphrase", "needs the passphrase") { VaultExporter.openKeyBackup(byPassphrase) }
        failsWith<ObscuraException>("no phrase", "needs the recovery phrase") { VaultExporter.openKeyBackup(byPhrase) }
        failsWith<ObscuraException>("another file", "not an Obscura key backup") { VaultExporter.openKeyBackup("""{"format":"other"}""") }
        failsWith<ObscuraException>("not JSON", "not an Obscura key backup") { VaultExporter.openKeyBackup("PK\u0003\u0004") }
        failsWith<ObscuraException>("a cost that would exhaust the memory", "memory cost") {
            VaultExporter.openKeyBackup(byPassphrase.replace("\"m\": 64", "\"m\": 4194304"), passphrase = "seal \u00BD")
        }
        failsWith<ObscuraException>("a damaged salt", "damaged") {
            VaultExporter.openKeyBackup(byPassphrase.replace(Regex("\"salt\": \"[^\"]+\""), "\"salt\": 5"), passphrase = "seal \u00BD")
        }
        // What people did with the old instructions: save the backup under the manifest's name.
        val misplaced = ObscuraVault.inspect(with(plain))
        assertEquals(VaultState.DAMAGED, misplaced.state)
        assertTrue("key backup was saved under this name" in misplaced.problem!!.message!!)
    }

    @Test
    fun `a backup follows the stored manifest, and does without it when it is gone`() {
        Keyring.changePassword(reopen(memory), PASSWORD, "new one", FAST)
        assertNotNull(ObscuraVault.restoreWithPassword(with(null), VaultExporter.openKeyBackup(VaultExporter.keyBackup(vault)), "new one"))
        memory.delete(VaultManifest.MANIFEST_PATH)
        assertNotNull(ObscuraVault.restoreWithPassword(memory, VaultExporter.openKeyBackup(VaultExporter.keyBackup(vault)), PASSWORD))
    }

    @Test
    fun `the file says how to use it`() {
        for (text in listOf(plain, byPassphrase, byPhrase)) {
            val readme = (ObscuraJson.parseObject(text)["readme"] as List<*>).joinToString(" ")
            assertTrue("restore this key backup" in readme)
            assertFalse('\u2014' in readme)
        }
        assertTrue("64 MB of memory" in VaultExporter.sealedKeyBackup(vault, passphrase = "x", profile = ObscuraVault.Argon2Profile(65536, 1, 1)))
    }
}
