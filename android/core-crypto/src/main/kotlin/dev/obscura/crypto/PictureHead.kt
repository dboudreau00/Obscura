package dev.obscura.crypto

import kotlin.math.abs

/**
 * What a picture says about itself in the first bytes of its file: how large it is and which way up.
 *
 * Asked before anything is decoded. A file of a few kilobytes can claim to be 60,000 pixels wide and high, and whoever
 * believes it needs fourteen gigabytes. The name does not count either: many things are called ".jpg".
 *
 * @param width As it is stored, before it is turned.
 * @param orientation What the camera has noted, from 1 to 8. From 5 on the picture lies on its side.
 */
data class PictureHead(val width: Int, val height: Int, val orientation: Int = 1) {
    val pixels: Long get() = width.toLong() * height

    sealed interface Answer {
        class Known(val head: PictureHead) : Answer

        /** The answer lies further down in the file. */
        data object More : Answer

        /** No picture that is known here. */
        data object None : Answer
    }

    companion object {
        /** Read the head from the first [length] of [bytes]. */
        fun read(bytes: ByteArray, length: Int = bytes.size): Answer = Reader(bytes, length).read()
    }

    private class Reader(private val bytes: ByteArray, private val length: Int) {
        private fun byte(at: Int) = bytes[at].toInt() and 0xFF
        private fun short(at: Int) = byte(at) shl 8 or byte(at + 1)
        private fun shortLittle(at: Int) = byte(at) or (byte(at + 1) shl 8)
        private fun int(at: Int): Long = (short(at).toLong() shl 16) or short(at + 2).toLong()
        private fun intLittle(at: Int): Long = shortLittle(at).toLong() or (shortLittle(at + 2).toLong() shl 16)
        private fun threeLittle(at: Int) = (shortLittle(at) or (byte(at + 2) shl 16)).toLong()
        private fun says(at: Int, text: String) = at + text.length <= length && text.indices.all { byte(at + it) == text[it].code }

        /** A picture without any width or height is none. */
        private fun of(width: Long, height: Long, orientation: Int = 1): Answer =
            if (width in 1..Int.MAX_VALUE && height in 1..Int.MAX_VALUE) Answer.Known(PictureHead(width.toInt(), height.toInt(), orientation)) else Answer.None

        private fun of(width: Int, height: Int) = of(width.toLong(), height.toLong())

        fun read(): Answer = when {
            length < 32 -> Answer.More
            short(0) == 0xFFD8 -> jpeg()
            byte(0) == 0x89 && says(1, "PNG\r\n") -> if (says(12, "IHDR")) of(int(16), int(20)) else Answer.None
            says(0, "GIF87a") || says(0, "GIF89a") -> gif()
            says(0, "RIFF") && says(8, "WEBP") -> webp()
            says(0, "BM") ->
                if (intLittle(14) == 12L) of(shortLittle(18), shortLittle(20))
                else of(abs(intLittle(18).toInt().toLong()), abs(intLittle(22).toInt().toLong()))
            says(4, "ftyp") -> boxes()
            else -> Answer.None
        }

        /** One segment after the other, until the one that has the size in it. */
        private fun jpeg(): Answer {
            var orientation = 1
            var at = 2
            while (true) {
                if (at + 9 > length) return Answer.More
                if (byte(at) != 0xFF) return Answer.None
                val marker = byte(at + 1)
                if (marker == 0xFF) {
                    at++ // padding
                    continue
                }
                val size = short(at + 2)
                // The end, or the picture itself, and no size before it.
                if (size < 2 || marker == 0xD9 || marker == 0xDA) return Answer.None
                if (marker in 0xC0..0xCF && marker != 0xC4 && marker != 0xC8 && marker != 0xCC) {
                    return of(short(at + 7).toLong(), short(at + 5).toLong(), orientation)
                }
                if (marker == 0xE1) {
                    if (at + 2 + size > length) return Answer.More
                    if (says(at + 4, "Exif\u0000\u0000")) orientation = orientationIn(at + 10, at + 2 + size)
                }
                at += 2 + size
            }
        }

        private fun orientationIn(from: Int, end: Int): Int {
            if (end - from < 8) return 1
            val little = byte(from) == 'I'.code
            fun number(at: Int) = if (little) shortLittle(at) else short(at)
            val directory = from + (if (little) intLittle(from + 4) else int(from + 4))
            if (directory + 2 > end) return 1
            var at = directory.toInt() + 2
            repeat(number(directory.toInt())) {
                if (at + 12 > end) return 1
                if (number(at) == 0x0112) return number(at + 8).takeIf { it in 1..8 } ?: 1
                at += 12
            }
            return 1
        }

        /** The first frame can be larger than the whole picture says it is, and a decoder makes room for that. */
        private fun gif(): Answer {
            val colors = byte(10)
            var at = 13 + if (colors and 0x80 != 0) 3 shl ((colors and 7) + 1) else 0
            while (true) {
                if (at + 10 > length) return Answer.More
                if (byte(at) == 0x2C) {
                    return of(maxOf(shortLittle(6), shortLittle(at + 1) + shortLittle(at + 5)), maxOf(shortLittle(8), shortLittle(at + 3) + shortLittle(at + 7)))
                }
                if (byte(at) != 0x21) return Answer.None
                at += 2
                while (true) {
                    if (at >= length) return Answer.More
                    val size = byte(at)
                    at += 1 + size
                    if (size == 0) break
                }
            }
        }

        private fun webp(): Answer = when {
            says(12, "VP8X") -> of(1 + threeLittle(24), 1 + threeLittle(27))
            says(12, "VP8 ") -> of(shortLittle(26) and 0x3FFF, shortLittle(28) and 0x3FFF)
            says(12, "VP8L") -> intLittle(21).let { bits -> of(1 + (bits and 0x3FFF), 1 + (bits shr 14 and 0x3FFF)) }
            else -> Answer.None
        }

        /** AVIF and HEIC are files of boxes in boxes. Several of them can say how large something is, and the largest counts. */
        private fun boxes(): Answer {
            var largest: PictureHead? = null
            var isCut = false
            fun look(from: Int, to: Int, inside: String) {
                var at = from
                while (at + 8 <= to) {
                    val size = int(at)
                    // To the end of the file, or a length of 64 bits. Neither has the answer in it.
                    if (size < 8) return
                    if (at + size > length) {
                        isCut = true
                        return
                    }
                    val name = String(bytes, at + 4, 4, Charsets.ISO_8859_1)
                    val end = (at + size).toInt()
                    if (name == "ispe" && size >= 20) {
                        val head = (of(int(at + 12), int(at + 16)) as? Answer.Known)?.head
                        if (head != null && head.pixels > (largest?.pixels ?: 0)) largest = head
                    }
                    if (name == "meta") look(at + 12, end, name)
                    if (name == "iprp" && inside == "meta" || name == "ipco" && inside == "iprp") look(at + 8, end, name)
                    at = end
                }
                // Not even the beginning of the next one is there yet.
                if (at < length && to == length) isCut = true
            }
            look(0, length, "")
            return largest?.let { Answer.Known(it) } ?: if (isCut) Answer.More else Answer.None
        }
    }
}
