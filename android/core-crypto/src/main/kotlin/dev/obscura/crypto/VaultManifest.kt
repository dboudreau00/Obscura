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
    /**
     * The exact text this was parsed from. This parser ignores fields it does not need, so a key backup or a
     * change that started from the parsed object would quietly drop them.
     */
    val rawJson: String,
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
        val createdAt: String? = null,
    ) {
        internal class Bytes(val salt: ByteArray, val nonce: ByteArray, val ciphertext: ByteArray)

        /**
         * The wrap's bytes, checked.
         *
         * Checked here and not while parsing. One damaged wrap must not close a vault that still opens another
         * way, and it must not be reported as a wrong password either.
         */
        internal fun decode(): Bytes {
            try {
                val bytes = Bytes(ObscuraCrypto.fromB64u(kdfSalt), ObscuraCrypto.fromB64u(nonce), ObscuraCrypto.fromB64u(ciphertext))
                if (bytes.salt.size >= 8 && bytes.nonce.size == ObscuraCrypto.GCM_NONCE_LEN &&
                    bytes.ciphertext.size == ObscuraCrypto.MASTER_KEY_LEN + ObscuraCrypto.GCM_TAG_LEN
                ) {
                    return bytes
                }
            } catch (_: IllegalArgumentException) {
                // Not base64url. Same answer as a wrong length.
            }
            val phrase = type == "recovery"
            throw DamagedManifestException(
                "The key for your ${if (phrase) "recovery phrase" else type} is damaged in $MANIFEST_PATH. " +
                    "Use ${if (phrase) "your password" else "your recovery phrase"}, or restore the file from a key backup.",
            )
        }
    }

    fun wrapOfType(type: String): KeyWrap? = keyWraps.firstOrNull { it.type == type }

    companion object {
        const val FORMAT = "OBSCURA-1"
        const val FORMAT_VERSION = 1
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
                    throw DamagedManifestException(
                        "$label asks for an Argon2 $name of $value, and only $min to $max is allowed.",
                    )
                }
            }
            check(m, "memory cost", MIN_ARGON_M, MAX_ARGON_M)
            check(t, "iteration count", MIN_ARGON_T, MAX_ARGON_T)
            check(p, "parallelism", MIN_ARGON_P, MAX_ARGON_P)
        }

        private fun damaged(what: String): Nothing = throw DamagedManifestException(
            "The file that opens this vault ($MANIFEST_PATH) is damaged: $what. Restore it from a key backup.",
        )

        fun parse(json: String): VaultManifest {
            val root =
                try {
                    // Some editors put a byte order mark in front. The browser drops it without a word.
                    ObscuraJson.parseObject(json.trimStart('\uFEFF'))
                } catch (_: ObscuraJson.JsonException) {
                    damaged("it cannot be read")
                }

            val format = root.string("format")
            if (format == "obscura-key-backup") {
                damaged("a key backup was saved under this name, and it is a wrapper around the real file")
            }
            if (format != null && format != FORMAT && format.startsWith("OBSCURA-")) throw NewerVersionException()
            if (format != FORMAT) damaged("its format is ${format ?: "missing"}")

            // Before anything else is looked at: a later version may have changed what the other fields mean.
            val version = root.int("version") ?: 0
            if (version > FORMAT_VERSION) throw NewerVersionException()
            if (version < 1) damaged("it has no usable version")

            val vaultId = root.string("vaultId")
            // vaultId goes into the header AAD, so a missing one fails much later and much less
            // clearly — as an integrity error on every file rather than as a bad manifest.
            if (vaultId.isNullOrEmpty() || vaultId.length > 256) damaged("it has no usable vault id")

            val chunkSize = root.obj("content")?.int("chunkSize")
            if (chunkSize == null || chunkSize < MIN_CHUNK_SIZE || chunkSize > MAX_CHUNK_SIZE) {
                damaged("its chunk size is ${chunkSize ?: "missing"}")
            }

            val wrapsJson = root.array("keyWraps")
            if (wrapsJson.isNullOrEmpty()) damaged("it holds no keys")

            val wraps = wrapsJson.map { element ->
                @Suppress("UNCHECKED_CAST")
                val wrap = element as? Map<String, Any?>
                val id = wrap?.string("id")
                val type = wrap?.string("type")
                if (id == null || type == null) damaged("one of its keys has no id or type")

                val nonce = wrap.string("nonce")
                val ciphertext = wrap.string("ciphertext")
                if (nonce == null || ciphertext == null) damaged("key $id is incomplete")

                val kdf = wrap.obj("kdf")
                val alg = kdf?.string("alg") ?: damaged("key $id does not say how it is derived")

                // Defaults match ARGON2_DEFAULT in crypto-core; only used when the wrap omits them,
                // which a conforming writer never does. A value that is there and is not a number is damage.
                fun cost(name: String, fallback: Int): Int =
                    if (kdf[name] == null) fallback else kdf.int(name) ?: damaged("key $id has an unusable cost")
                val m = cost("m", 65536)
                val t = cost("t", 3)
                val p = cost("p", 1)
                if (alg == "argon2id") assertArgon2Params(m, t, p, "The file that opens this vault ($MANIFEST_PATH)")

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
                    createdAt = wrap.string("createdAt"),
                )
            }

            return VaultManifest(format, version, vaultId, chunkSize, wraps, json)
        }
    }
}
