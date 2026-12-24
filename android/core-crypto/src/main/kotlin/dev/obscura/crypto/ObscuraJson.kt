package dev.obscura.crypto

/**
 * A small, strict JSON reader.
 *
 * Exists so the vault manifest can be parsed in `:core-crypto`, which is pure JVM. The obvious
 * alternative, `org.json`, ships *with Android* but not with the JVM, so using it would push
 * manifest parsing into `:app` — the module that cannot be built or tested without the Android SDK.
 * Given that the manifest is the one piece of the format an attacker can edit freely (it is
 * plaintext JSON in the user's Drive folder), leaving it in the untestable module is exactly
 * backwards.
 *
 * Strict on purpose: no trailing commas, no comments, no NaN, no single quotes. A manifest that is
 * not spec JSON is a manifest something has tampered with or truncated, and guessing at intent is
 * how parsers become attack surface. Nesting depth is capped so a deeply nested document cannot
 * exhaust the stack.
 */
object ObscuraJson {

    private const val MAX_DEPTH = 64

    class JsonException(message: String) : Exception(message)

    /**
     * Parses a document and returns `Map<String, Any?>`, `List<Any?>`, `String`, `Double`, `Long`,
     * `Boolean`, or null.
     */
    fun parse(text: String): Any? {
        val reader = Reader(text)
        reader.skipWhitespace()
        val value = reader.readValue(0)
        reader.skipWhitespace()
        if (!reader.atEnd()) throw JsonException("trailing content after JSON value")
        return value
    }

    /** Parses a document that must be an object. */
    fun parseObject(text: String): Map<String, Any?> {
        val value = parse(text)
        @Suppress("UNCHECKED_CAST")
        return value as? Map<String, Any?> ?: throw JsonException("expected a JSON object")
    }

    private class Reader(private val text: String) {
        private var position = 0

        fun atEnd(): Boolean = position >= text.length

        fun skipWhitespace() {
            while (position < text.length && text[position].isJsonWhitespace()) position++
        }

        fun readValue(depth: Int): Any? {
            if (depth > MAX_DEPTH) throw JsonException("JSON nested more than $MAX_DEPTH deep")
            if (atEnd()) throw JsonException("unexpected end of JSON")
            return when (val c = text[position]) {
                '{' -> readObject(depth)
                '[' -> readArray(depth)
                '"' -> readString()
                't' -> readLiteral("true", true)
                'f' -> readLiteral("false", false)
                'n' -> readLiteral("null", null)
                else ->
                    if (c == '-' || c in '0'..'9') readNumber()
                    else throw JsonException("unexpected character '$c' at $position")
            }
        }

        private fun readObject(depth: Int): Map<String, Any?> {
            expect('{')
            val out = LinkedHashMap<String, Any?>()
            skipWhitespace()
            if (peek() == '}') {
                position++
                return out
            }
            while (true) {
                skipWhitespace()
                val key = readString()
                skipWhitespace()
                expect(':')
                skipWhitespace()
                out[key] = readValue(depth + 1)
                skipWhitespace()
                when (val c = next()) {
                    ',' -> continue
                    '}' -> return out
                    else -> throw JsonException("expected ',' or '}' but found '$c'")
                }
            }
        }

        private fun readArray(depth: Int): List<Any?> {
            expect('[')
            val out = ArrayList<Any?>()
            skipWhitespace()
            if (peek() == ']') {
                position++
                return out
            }
            while (true) {
                skipWhitespace()
                out.add(readValue(depth + 1))
                skipWhitespace()
                when (val c = next()) {
                    ',' -> continue
                    ']' -> return out
                    else -> throw JsonException("expected ',' or ']' but found '$c'")
                }
            }
        }

        private fun readString(): String {
            expect('"')
            val sb = StringBuilder()
            while (true) {
                if (atEnd()) throw JsonException("unterminated string")
                when (val c = text[position++]) {
                    '"' -> return sb.toString()
                    '\\' -> sb.append(readEscape())
                    else -> {
                        // Raw control characters are illegal in JSON strings. Accepting them would
                        // let a filename smuggle a newline into anything that logs it.
                        if (c < ' ') throw JsonException("unescaped control character in string")
                        sb.append(c)
                    }
                }
            }
        }

        private fun readEscape(): Char {
            if (atEnd()) throw JsonException("unterminated escape")
            return when (val c = text[position++]) {
                '"' -> '"'
                '\\' -> '\\'
                '/' -> '/'
                'b' -> '\b'
                'f' -> '\u000C' // Kotlin has no \f escape, unlike JSON
                'n' -> '\n'
                'r' -> '\r'
                't' -> '\t'
                'u' -> {
                    if (position + 4 > text.length) throw JsonException("truncated \\u escape")
                    val hex = text.substring(position, position + 4)
                    position += 4
                    hex.toIntOrNull(16)?.toChar() ?: throw JsonException("invalid \\u escape: $hex")
                }
                else -> throw JsonException("invalid escape '\\$c'")
            }
        }

        private fun readNumber(): Any {
            val start = position
            if (peek() == '-') position++
            while (!atEnd() && text[position] in '0'..'9') position++
            var isDecimal = false
            if (!atEnd() && text[position] == '.') {
                isDecimal = true
                position++
                while (!atEnd() && text[position] in '0'..'9') position++
            }
            if (!atEnd() && (text[position] == 'e' || text[position] == 'E')) {
                isDecimal = true
                position++
                if (!atEnd() && (text[position] == '+' || text[position] == '-')) position++
                while (!atEnd() && text[position] in '0'..'9') position++
            }
            val raw = text.substring(start, position)
            if (raw.isEmpty() || raw == "-") throw JsonException("malformed number at $start")
            // Integers stay Long so a chunk size or timestamp does not pick up float rounding on
            // the way through the parser.
            return if (isDecimal) {
                raw.toDoubleOrNull() ?: throw JsonException("malformed number: $raw")
            } else {
                raw.toLongOrNull() ?: raw.toDoubleOrNull() ?: throw JsonException("malformed number: $raw")
            }
        }

        private fun readLiteral(literal: String, value: Any?): Any? {
            if (!text.startsWith(literal, position)) {
                throw JsonException("unexpected token at $position")
            }
            position += literal.length
            return value
        }

        private fun peek(): Char? = if (atEnd()) null else text[position]

        private fun next(): Char {
            if (atEnd()) throw JsonException("unexpected end of JSON")
            return text[position++]
        }

        private fun expect(expected: Char) {
            val actual = next()
            if (actual != expected) throw JsonException("expected '$expected' but found '$actual'")
        }
    }

    private fun Char.isJsonWhitespace(): Boolean = this == ' ' || this == '\t' || this == '\n' || this == '\r'

    // ── typed accessors ─────────────────────────────────────────────────────────────────────────
    //
    // Every one returns null rather than throwing on a type mismatch. Callers decide what is
    // required; a parser that throws on an optional field turns a cosmetic omission into a vault
    // that will not open.

    fun Map<String, Any?>.string(key: String): String? = this[key] as? String

    fun Map<String, Any?>.int(key: String): Int? = when (val value = this[key]) {
        is Long -> if (value in Int.MIN_VALUE.toLong()..Int.MAX_VALUE.toLong()) value.toInt() else null
        is Double -> if (value % 1.0 == 0.0 && value.isFinite()) value.toInt() else null
        else -> null
    }

    fun Map<String, Any?>.boolean(key: String): Boolean? = this[key] as? Boolean

    @Suppress("UNCHECKED_CAST")
    fun Map<String, Any?>.obj(key: String): Map<String, Any?>? = this[key] as? Map<String, Any?>

    fun Map<String, Any?>.array(key: String): List<Any?>? = this[key] as? List<Any?>

    /**
     * Writes back what [parse] returned, indented by two spaces, so that a document can be changed without
     * losing the fields this code does not know.
     */
    fun write(value: Any?): String = StringBuilder().also { append(it, value, "") }.toString()

    private fun append(out: StringBuilder, value: Any?, indent: String) {
        val inner = "$indent  "
        when (value) {
            is Map<*, *> -> list(out, value.entries, '{', '}', indent) { (key, child) ->
                out.append(quote(key as String)).append(": ")
                append(out, child, inner)
            }
            is List<*> -> list(out, value, '[', ']', indent) { append(out, it, inner) }
            is String -> out.append(quote(value))
            // JSON has no infinity. A number too large to hold reads as one, and the browser writes null for it.
            is Double -> out.append(if (value.isFinite()) value.toString() else "null")
            else -> out.append(value.toString())
        }
    }

    private fun <T> list(out: StringBuilder, items: Collection<T>, open: Char, close: Char, indent: String, item: (T) -> Unit) {
        out.append(open)
        items.forEachIndexed { index, element ->
            out.append(if (index == 0) "\n" else ",\n").append(indent).append("  ")
            item(element)
        }
        if (items.isNotEmpty()) out.append('\n').append(indent)
        out.append(close)
    }

    /** Escapes and quotes a string for output. */
    fun quote(value: String): String {
        val sb = StringBuilder(value.length + 2)
        sb.append('"')
        for (c in value) {
            when {
                c == '"' -> sb.append("\\\"")
                c == '\\' -> sb.append("\\\\")
                c == '\n' -> sb.append("\\n")
                c == '\r' -> sb.append("\\r")
                c == '\t' -> sb.append("\\t")
                c < ' ' -> sb.append("\\u").append(c.code.toString(16).padStart(4, '0'))
                else -> sb.append(c)
            }
        }
        sb.append('"')
        return sb.toString()
    }
}
