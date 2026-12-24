package dev.obscura.crypto

import java.security.MessageDigest
import java.text.Normalizer
import java.util.Locale

/**
 * Recovery phrase — 24 words carrying the vault's 256-bit recovery secret.
 *
 * The Kotlin half of `packages/crypto-core/src/mnemonic.ts`. It must agree with it exactly: a
 * phrase written down while setting the vault up on a phone is expected to open that vault in a
 * browser months later, and the day someone reaches for it is the day they have already lost the
 * password. `vectors/mnemonic.json` pins both sides to the same phrases, the same tolerated
 * spellings, and the same rejections.
 *
 * This is a rendering of the existing recovery secret, not a new key type — nothing in the vault
 * format changes to support it. The encoding is BIP-39 (English, 24 words, 256 bits plus an 8-bit
 * SHA-256 checksum).
 */
object RecoveryPhrase {

    /** Bytes of entropy in a phrase — one recovery secret. */
    const val ENTROPY_BYTES = 32

    /** (256 entropy bits + 8 checksum bits) / 11 bits per word. */
    const val WORD_COUNT = 24

    /** No word of the list has more letters than this. A page that shows a phrase has to have room for as many. */
    const val LONGEST_WORD = 8

    /** Shortest abbreviation accepted. The list guarantees four letters are unambiguous. */
    private const val MIN_PREFIX = 4

    /** Why a phrase was rejected. Mirrors `PhraseError.reason` on the TypeScript side. */
    enum class Reason { LENGTH, WORD, CHECKSUM }

    data class WordProblem(val index: Int, val word: String, val suggestion: String?)

    class PhraseException(
        message: String,
        val reason: Reason,
        val problems: List<WordProblem> = emptyList(),
    ) : IllegalArgumentException(message)

    /** The 2048 words, in index order. */
    val words: List<String> get() = RecoveryWordlist.words

    /**
     * Normalise a phrase for comparison and lookup.
     *
     * NFKD before lowercasing, because a phrase pasted out of a PDF or a password manager can carry
     * composed characters and non-breaking spaces; every kind of whitespace and punctuation
     * collapses, because people paste phrases out of numbered lists.
     */
    fun normalize(phrase: String): String =
        Normalizer.normalize(phrase, Normalizer.Form.NFKD)
            .lowercase(Locale.ROOT)
            .replace(Regex("[^a-z]+"), " ")
            .trim()

    fun split(phrase: String): List<String> {
        val normalized = normalize(phrase)
        return if (normalized.isEmpty()) emptyList() else normalized.split(" ")
    }

    /**
     * Resolve one typed token to a wordlist index, or null.
     *
     * Exact matches win outright; only then are abbreviations considered, and only at four letters
     * or more. `act` is a word in its own right *and* the start of `action`, `actor`, `actress`, and
     * `actual`, so a shorter prefix rule would make two different words interchangeable at unlock.
     */
    fun resolveWord(token: String): Int? {
        RecoveryWordlist.index[token]?.let { return it }
        if (token.length < MIN_PREFIX) return null

        var found = -1
        for ((i, word) in RecoveryWordlist.words.withIndex()) {
            if (!word.startsWith(token)) continue
            if (found >= 0) return null
            found = i
        }
        return if (found >= 0) found else null
    }

    /**
     * The single most likely word a user meant, or null when it is not obvious.
     *
     * One edit only, and only when exactly one candidate is that close. Offering five guesses for a
     * secret nobody can reset is worse than offering none: it invites picking the wrong one.
     */
    fun suggestWord(token: String): String? {
        var candidate: String? = null
        for (word in RecoveryWordlist.words) {
            if (kotlin.math.abs(word.length - token.length) > 1) continue
            if (!withinOneEdit(token, word)) continue
            if (candidate != null) return null
            candidate = word
        }
        return candidate
    }

    private fun withinOneEdit(a: String, b: String): Boolean {
        if (a == b) return true
        val short = if (a.length <= b.length) a else b
        val long = if (a.length <= b.length) b else a
        if (long.length - short.length > 1) return false

        var i = 0
        var j = 0
        var edits = 0
        while (i < short.length && j < long.length) {
            if (short[i] == long[j]) {
                i++
                j++
                continue
            }
            if (++edits > 1) return false
            if (short.length == long.length) i++
            j++
        }
        return edits + (long.length - j) + (short.length - i) <= 1
    }

    private fun sha256(input: ByteArray): ByteArray =
        MessageDigest.getInstance("SHA-256").digest(input)

    private fun checksumByte(entropy: ByteArray): Int = sha256(entropy)[0].toInt() and 0xff

    /** 32 bytes of recovery secret to the 24 words that encode it. */
    fun encode(secret: ByteArray): String {
        require(secret.size == ENTROPY_BYTES) {
            "a recovery phrase encodes exactly $ENTROPY_BYTES bytes"
        }

        val bytes = ByteArray(ENTROPY_BYTES + 1)
        System.arraycopy(secret, 0, bytes, 0, ENTROPY_BYTES)
        bytes[ENTROPY_BYTES] = checksumByte(secret).toByte()

        val out = ArrayList<String>(WORD_COUNT)
        var acc = 0
        var bits = 0
        for (byte in bytes) {
            acc = (acc shl 8) or (byte.toInt() and 0xff)
            bits += 8
            while (bits >= 11) {
                out.add(RecoveryWordlist.words[(acc ushr (bits - 11)) and 0x7ff])
                bits -= 11
            }
        }
        return out.joinToString(" ")
    }

    /**
     * The 24 words back to 32 bytes.
     *
     * Throws [PhraseException] carrying the position of each unreadable word, so the UI can mark the
     * box that is wrong rather than rejecting the whole phrase.
     */
    fun decode(phrase: String): ByteArray {
        val tokens = split(phrase)
        if (tokens.size != WORD_COUNT) {
            throw PhraseException(
                "A recovery phrase is $WORD_COUNT words, and this one has ${tokens.size}.",
                Reason.LENGTH,
            )
        }

        val indices = ArrayList<Int>(WORD_COUNT)
        val problems = ArrayList<WordProblem>()
        for ((i, token) in tokens.withIndex()) {
            val resolved = resolveWord(token)
            if (resolved == null) {
                problems.add(WordProblem(i, token, suggestWord(token)))
            } else {
                indices.add(resolved)
            }
        }
        if (problems.isNotEmpty()) {
            val list = problems.joinToString(", ") { "#${it.index + 1} \"${it.word}\"" }
            throw PhraseException("Not a recovery word: $list", Reason.WORD, problems)
        }

        val bytes = ByteArray(ENTROPY_BYTES + 1)
        var acc = 0
        var bits = 0
        var out = 0
        for (value in indices) {
            acc = (acc shl 11) or value
            bits += 11
            while (bits >= 8) {
                bytes[out++] = ((acc ushr (bits - 8)) and 0xff).toByte()
                bits -= 8
            }
        }

        val secret = bytes.copyOf(ENTROPY_BYTES)
        if ((bytes[ENTROPY_BYTES].toInt() and 0xff) != checksumByte(secret)) {
            // Every single-word and adjacent-swap error lands here with probability 255/256. The
            // message says which fact is actionable: the words are all real, so what is wrong is
            // which ones or in what order.
            secret.fill(0)
            throw PhraseException(
                "The words are all real, but together they do not check out. One is wrong or out of order.",
                Reason.CHECKSUM,
            )
        }
        return secret
    }

    /** True if the phrase decodes cleanly. For live validation while typing. */
    fun isValid(phrase: String): Boolean = try {
        decode(phrase).fill(0)
        true
    } catch (_: IllegalArgumentException) {
        false
    }

    /**
     * A short, non-secret check value.
     *
     * Two bytes of a domain-separated hash: enough to compare what is on paper against what the app
     * shows, far too little to attack a 256-bit secret. Derived through a hash so it reveals no bit
     * of the secret itself.
     */
    fun fingerprint(secret: ByteArray): String {
        val tag = "obscura/v1/phrase-fingerprint".toByteArray(Charsets.UTF_8)
        val digest = sha256(tag + secret)
        return ObscuraCrypto.toHex(digest.copyOf(2)).uppercase(Locale.ROOT)
    }

    /**
     * The same secret as a Crockford base32 string, grouped in fives.
     *
     * Kept alongside the phrase rather than instead of it. Twenty-four words is the better thing to
     * write on paper, but some people would rather paste one short string into a password manager,
     * and refusing them that just pushes them to photograph the phrase — which is worse. Crockford's
     * alphabet omits I, L, O and U precisely so a handwritten copy survives being read back.
     */
    fun toShortCode(secret: ByteArray): String {
        val alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        val out = StringBuilder()
        var value = 0
        var bits = 0
        for (byte in secret) {
            value = (value shl 8) or (byte.toInt() and 0xff)
            bits += 8
            while (bits >= 5) {
                out.append(alphabet[(value ushr (bits - 5)) and 31])
                bits -= 5
            }
        }
        if (bits > 0) out.append(alphabet[(value shl (5 - bits)) and 31])
        return out.chunked(5).joinToString("-")
    }

    /** Generate a fresh phrase and the secret it encodes. The caller wraps the secret. */
    fun generate(): Pair<String, ByteArray> {
        val secret = ObscuraCrypto.randomBytes(ENTROPY_BYTES)
        return encode(secret) to secret
    }

    /**
     * Word positions to quiz the user on.
     *
     * Confirming a phrase by asking for the whole thing back trains people to copy and paste it,
     * which defeats the point; three positions prove it was actually written down.
     */
    fun confirmationPositions(count: Int): List<Int> {
        val wanted = count.coerceIn(0, WORD_COUNT)
        val chosen = LinkedHashSet<Int>()
        // Redraw rather than cycling a fixed buffer: a buffer that happened to hold only duplicate
        // positions would spin forever, and "unlikely" is not a termination argument.
        while (chosen.size < wanted) {
            for (byte in ObscuraCrypto.randomBytes(16)) {
                chosen.add((byte.toInt() and 0xff) % WORD_COUNT)
                if (chosen.size == wanted) break
            }
        }
        return chosen.sorted()
    }
}
