package dev.obscura.crypto

import dev.obscura.crypto.ObscuraJson.array
import dev.obscura.crypto.ObscuraJson.int
import dev.obscura.crypto.ObscuraJson.obj
import dev.obscura.crypto.ObscuraJson.string

/**
 * Parses `vault.obscura.json` (docs/CRYPTO-SPEC.md §4).
 *
 * The manifest holds no secrets — only *wrapped* key blobs — so it is safe for the storage provider
 * to hold. It is also **unauthenticated**: plaintext JSON in the user's Drive folder, editable by
 * anyone who can write there. Every field is therefore hostile input until validated, and the
 * validation here mirrors `parseManifest` in packages/crypto-core/src/vault.ts field for field. A
 * manifest one implementation accepts and the other rejects is a cross-platform unlock failure.
 *
 * Argon2 parameters are read per wrap rather than assumed: a vault created on a desktop at 64 MiB
 * must still open on a phone, and a phone-created vault at reduced cost must still open on the web.
 * Hard-coding either would silently break cross-device unlock.
 */
data class VaultManifest(
    val format: String,
    val version: Int,
    val vaultId: String,
    val chunkSize: Int,
    val keyWraps: List<KeyWrap>,
) {
    data class KeyWrap(
        val id: String,
        val type: String,
        val label: String,
        val kdfAlg: String,
        val kdfSalt: String,
        val nonce: String,
        val ciphertext: String,
        val argonMemoryKiB: Int,
        val argonIterations: Int,
        val argonParallelism: Int,
        val credentialId: String?,
    )

    fun wrapOfType(type: String): KeyWrap? = keyWraps.firstOrNull { it.type == type }

    class ManifestException(message: String) : Exception(message)

    companion object {
        const val FORMAT = "OBSCURA-1"
        const val MANIFEST_PATH = "vault.obscura.json"

        /**
         * Bounds on a manifest-declared chunk size. A value of 0 hangs the encryptor in a loop that
         * never advances; 2^31 makes the first write allocate until the process dies. Both are
         * reachable from a truncated file, let alone a deliberate one.
         */
        private const val MIN_CHUNK_SIZE = 1024
        private const val MAX_CHUNK_SIZE = 64 * 1024 * 1024

        fun parse(json: String): VaultManifest {
            val root =
                try {
                    ObscuraJson.parseObject(json)
                } catch (error: ObscuraJson.JsonException) {
                    throw ManifestException("vault manifest is not valid JSON: ${error.message}")
                }

            val format = root.string("format")
            if (format != FORMAT) throw ManifestException("unsupported vault format: $format")

            val version = root.int("version") ?: throw ManifestException("vault manifest has no usable version")
            if (version < 1) throw ManifestException("vault manifest has no usable version")

            val vaultId = root.string("vaultId")
            // vaultId goes into the header AAD, so a missing one fails much later and much less
            // clearly — as an integrity error on every file rather than as a bad manifest.
            if (vaultId.isNullOrEmpty() || vaultId.length > 256) {
                throw ManifestException("vault manifest has no usable vault id")
            }

            val chunkSize = root.obj("content")?.int("chunkSize")
                ?: throw ManifestException("vault manifest declares no chunk size")
            if (chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
                throw ManifestException("vault manifest declares an implausible chunk size: $chunkSize")
            }

            val wrapsJson = root.array("keyWraps")
            if (wrapsJson.isNullOrEmpty()) throw ManifestException("vault manifest has no key wraps")

            val wraps = wrapsJson.map { element ->
                @Suppress("UNCHECKED_CAST")
                val wrap = element as? Map<String, Any?> ?: throw ManifestException("malformed key wrap")
                val id = wrap.string("id")
                val type = wrap.string("type")
                if (id == null || type == null) throw ManifestException("key wrap is missing an id or type")

                val nonce = wrap.string("nonce")
                val ciphertext = wrap.string("ciphertext")
                if (nonce == null || ciphertext == null) {
                    throw ManifestException("key wrap $id is missing its nonce or ciphertext")
                }

                val kdf = wrap.obj("kdf") ?: throw ManifestException("key wrap $id has no key-derivation parameters")
                val alg = kdf.string("alg") ?: throw ManifestException("key wrap $id has no key-derivation parameters")

                KeyWrap(
                    id = id,
                    type = type,
                    label = wrap.string("label") ?: type,
                    kdfAlg = alg,
                    kdfSalt = kdf.string("salt") ?: "",
                    nonce = nonce,
                    ciphertext = ciphertext,
                    // Defaults match ARGON2_DEFAULT in crypto-core; only used when the wrap omits
                    // them, which a conforming writer never does.
                    argonMemoryKiB = kdf.int("m") ?: 65536,
                    argonIterations = kdf.int("t") ?: 3,
                    argonParallelism = kdf.int("p") ?: 1,
                    credentialId = kdf.string("credentialId"),
                )
            }

            return VaultManifest(format, version, vaultId, chunkSize, wraps)
        }
    }
}
