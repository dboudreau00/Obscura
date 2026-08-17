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

        /**
         * Bounds on manifest-declared Argon2 cost, mirroring ARGON2_LIMITS in crypto-core/types.ts.
         *
         * The chunk size above was bounded from the start and these were not, which left the one
         * field that goes straight to the KDF as the only unchecked one.
         *
         * **The ceiling is the security property.** An unbounded `m` is a permanent lockout that
         * anyone able to write to the storage folder can install: cost scales linearly, so
         * `m = 4194304` asks a phone to allocate four gigabytes on every unlock attempt and it is
         * killed instead.
         *
         * **The floor is only a sanity check.** Rejecting a cheap wrap on read defends against
         * nobody: an attacker who rewrites this to `m = 8` does not weaken the wrap, they break it,
         * because the KEK no longer derives. Choosing a weak profile is a decision only the code
         * creating a vault can make. So the floor rejects invalid values — zero and negative, which
         * degenerate the KDF — and 8 KiB per lane is Argon2's own minimum.
         */
        private const val MIN_ARGON_M = 8
        private const val MAX_ARGON_M = 1048576
        private const val MIN_ARGON_T = 1
        private const val MAX_ARGON_T = 16
        private const val MIN_ARGON_P = 1
        private const val MAX_ARGON_P = 4

        internal fun assertArgon2Params(m: Int, t: Int, p: Int, label: String) {
            fun check(value: Int, name: String, min: Int, max: Int) {
                if (value < min || value > max) {
                    throw ManifestException(
                        "$label declares an out-of-range Argon2 $name: $value (allowed $min–$max)",
                    )
                }
            }
            check(m, "memory", MIN_ARGON_M, MAX_ARGON_M)
            check(t, "iteration count", MIN_ARGON_T, MAX_ARGON_T)
            check(p, "parallelism", MIN_ARGON_P, MAX_ARGON_P)
        }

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

                // Defaults match ARGON2_DEFAULT in crypto-core; only used when the wrap omits them,
                // which a conforming writer never does.
                val m = kdf.int("m") ?: 65536
                val t = kdf.int("t") ?: 3
                val p = kdf.int("p") ?: 1
                if (alg == "argon2id") assertArgon2Params(m, t, p, "vault manifest")

                KeyWrap(
                    id = id,
                    type = type,
                    label = wrap.string("label") ?: type,
                    kdfAlg = alg,
                    kdfSalt = kdf.string("salt") ?: "",
                    nonce = nonce,
                    ciphertext = ciphertext,
                    argonMemoryKiB = m,
                    argonIterations = t,
                    argonParallelism = p,
                    credentialId = kdf.string("credentialId"),
                )
            }

            return VaultManifest(format, version, vaultId, chunkSize, wraps)
        }
    }
}
