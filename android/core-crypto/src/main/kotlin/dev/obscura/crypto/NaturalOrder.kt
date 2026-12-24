package dev.obscura.crypto

/** The order in which people expect names: 2 before 10, and capitals like small letters. */
object NaturalOrder : Comparator<String> {
    override fun compare(a: String, b: String): Int {
        var i = 0
        var j = 0
        while (i < a.length && j < b.length) {
            if (a[i].isAsciiDigit() && b[j].isAsciiDigit()) {
                val x = a.numberAt(i)
                val y = b.numberAt(j)
                // By length first, because a serial number can be longer than any kind of integer.
                val (m, n) = x.trimStart('0') to y.trimStart('0')
                val order = if (m.length != n.length) m.length - n.length else m.compareTo(n)
                if (order != 0) return order
                i += x.length
                j += y.length
            } else {
                val order = a[i].lowercaseChar().compareTo(b[j].lowercaseChar())
                if (order != 0) return order
                i++
                j++
            }
        }
        return (a.length - i) - (b.length - j)
    }

    private fun Char.isAsciiDigit() = this in '0'..'9'

    private fun String.numberAt(start: Int): String {
        var end = start
        while (end < length && this[end].isAsciiDigit()) end++
        return substring(start, end)
    }
}
