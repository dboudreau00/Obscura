package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.io.File

/**
 * JUnit entry point for the cross-implementation vectors, plus Kotlin-only behavioural checks.
 *
 * `CrossImplementationTest.vectorsMatch` is the release gate: if it fails, an Android-written vault
 * will not open on the web.
 */
class CrossImplementationTest {

    private fun vectorDir(): File {
        // Works from either the module dir (Gradle) or the repo root.
        val candidates = listOf(
            File("../../packages/crypto-core/vectors"),
            File("../packages/crypto-core/vectors"),
            File("packages/crypto-core/vectors"),
        )
        return candidates.firstOrNull { it.isDirectory }
            ?: error("vector directory not found; run `npm run vectors -w @obscura/crypto-core` first")
    }

    @Test
    fun vectorsMatch() {
        assertEquals("Kotlin/TypeScript vector mismatch", 0, runVectors(vectorDir()))
    }

    /**
     * The vault-level gate.
     *
     * Matching primitives are not enough: two implementations can agree on every cipher and still
     * disagree on how a vault is assembled, producing an Android vault the web cannot list. This is
     * the check that caught the two sorting directory listings differently.
     */
    @Test
    fun wholeVaultFixtureOpens() {
        assertEquals("vault-layout mismatch", 0, runVaultFixture(vectorDir()))
    }

    /**
     * The Drive client against a fake Drive over real HTTP.
     *
     * Binds an ephemeral loopback port and speaks the subset of the v3 API the backend uses, so the
     * query strings, multipart framing, `Range` headers, and resumable handshake are all genuinely
     * exercised rather than mocked away.
     */
    @Test
    fun driveBackendBehavesAgainstAFakeDrive() {
        assertEquals("Drive backend failures", 0, runDriveBackendChecks())
    }

    /**
     * The on-device backend and a full vault round trip on disk.
     *
     * This is the storage the app uses out of the box, so it is the path a user hits first — and
     * "create a vault, kill the process, reopen it" is the case that matters, not the individual
     * methods.
     */
    @Test
    fun fileSystemBackendRoundTrips() {
        assertEquals("filesystem backend failures", 0, runFileSystemBackendChecks())
    }

    /**
     * The escape hatch.
     *
     * Reading the archive back with the JDK's own ZIP reader rather than our writer's assumptions,
     * because an export that only this code can open is not an escape from anything. The check that
     * matters most is that the trash stays out: an archive the user hands to somebody else must not
     * contain the files they deliberately deleted.
     */
    @Test
    fun vaultExportsAndKeyBackupRestores() {
        assertEquals("vault export failures", 0, runVaultExporterChecks())
    }

    @Test
    fun contentRoundTripsAtRandom() {
        val key = ObscuraCrypto.MasterKey.generate()
        for (size in listOf(0, 1, 1000, 262144, 262145, 700000)) {
            val plaintext = ObscuraCrypto.randomBytes(size)
            val ciphertext = ObscuraCrypto.encryptContent(key.encKey, "vlt_x", plaintext)
            assertEquals(
                ObscuraCrypto.ciphertextSizeOf(size.toLong()),
                ciphertext.size.toLong(),
            )
            assertArrayEqualsMsg(
                "round trip failed at size $size",
                plaintext,
                ObscuraCrypto.decryptContent(key.encKey, "vlt_x", ciphertext),
            )
        }
    }

    @Test
    fun rejectsWrongVault() {
        val key = ObscuraCrypto.MasterKey.generate()
        val ciphertext = ObscuraCrypto.encryptContent(key.encKey, "vlt_a", "secret".toByteArray())
        assertThrows(Exception::class.java) {
            ObscuraCrypto.decryptContent(key.encKey, "vlt_b", ciphertext)
        }
    }

    @Test
    fun filenamesAreDeterministicPerDirectory() {
        val key = ObscuraCrypto.MasterKey.generate()
        assertEquals(
            ObscuraCrypto.encryptName(key, "d1", "photo.jpg"),
            ObscuraCrypto.encryptName(key, "d1", "photo.jpg"),
        )
        assertNotEquals(
            ObscuraCrypto.encryptName(key, "d1", "photo.jpg"),
            ObscuraCrypto.encryptName(key, "d2", "photo.jpg"),
        )
        assertEquals(
            "photo.jpg",
            ObscuraCrypto.decryptName(key, "d1", ObscuraCrypto.encryptName(key, "d1", "photo.jpg")),
        )
    }

    @Test
    fun rejectsPathTraversalNames() {
        val key = ObscuraCrypto.MasterKey.generate()
        for (bad in listOf("..", ".", "a/b", "a\\b", "")) {
            assertThrows(IllegalArgumentException::class.java) {
                ObscuraCrypto.encryptName(key, "d", bad)
            }
        }
    }

    private fun assertArrayEqualsMsg(message: String, expected: ByteArray, actual: ByteArray) {
        if (!expected.contentEquals(actual)) throw AssertionError(message)
    }
}
