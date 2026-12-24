package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.util.Base64
import kotlin.random.Random

/** The same heads as in the tests of the desktop app. None of it is decoded here. */
class PictureHeadTest {
    private fun hex(text: String) = text.filter { !it.isWhitespace() }.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
    private fun base64(text: String) = Base64.getDecoder().decode(text)

    private fun box(name: String, vararg content: ByteArray): ByteArray {
        val size = 8 + content.sumOf { it.size }
        return ByteBuffer.allocate(size).putInt(size).put(name.toByteArray()).apply { content.forEach { put(it) } }.array()
    }

    private fun size(width: Int, height: Int) = ByteBuffer.allocate(12).putInt(0).putInt(width).putInt(height).array()

    /** The segments of a JPEG up to its size, with a note about how the camera was held. */
    private fun jpeg(orientation: Int, little: Boolean = false): ByteArray {
        val held = "%02x".format(orientation)
        val note = if (little) "49492A00 08000000 0100 1201 0300 01000000 ${held}00 0000 00000000" else "4D4D002A 00000008 0001 0112 0003 00000001 00$held 0000 00000000"
        return hex("FFD8 FFE00010 4A46494600 0101 00 0001 0001 0000 FFE10022 457869660000 $note FFC4 0004 0000 FFC0 0011 08 00C8 012C 03 01 11 00 02 11 01 03 11 01")
    }

    private val formats = listOf(
        Triple("jpeg, held to the side", "300x200 6", jpeg(6)),
        Triple("jpeg, the other byte order", "300x200 8", jpeg(8, little = true)),
        Triple("jpeg, a note that makes no sense", "300x200 1", jpeg(9)),
        Triple("png", "300x200 1", hex("89504E470D0A1A0A 0000000D 49484452 0000012C 000000C8 08 06 00 00 00 00000000")),
        Triple("gif with a frame that is larger", "60002x6 1", hex("474946383961 0400 0300 80 00 00 010203 040506 21F9 04 00000000 00 2C 0200 0100 60EA 0500 00 02 02 4401 00 3B")),
        Triple("bmp, upside down", "800x600 1", "BM".toByteArray() + ByteArray(12) + hex("28000000 20030000 A8FDFFFF") + ByteArray(30)),
        Triple("webp", "1x1 1", base64("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")),
        Triple("webp without loss", "1x1 1", base64("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")),
        Triple("webp with extras", "1x1 1", base64("UklGRkoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAwAAAARBxAR/Q9ERP8DAABWUDggGAAAABQBAJ0BKgEAAQAAAP4AAA3AAP7mtQAAAA==")),
        Triple(
            "heic, the largest of its parts", "4000x3000 1",
            box("ftyp", "heicmif1heic".toByteArray(), ByteArray(8)) +
                box("meta", ByteArray(4), box("hdlr", ByteArray(24)), box("iprp", box("ipco", box("ispe", size(160, 120)), box("ispe", size(4000, 3000))))) + box("mdat", ByteArray(64)),
        ),
        Triple("jpeg with filling between its parts", "300x200 1", hex("FFD8 FFFFFFE00010 4A46494600 0101 00 0001 0001 0000 FFFFC0 0011 08 00C8 012C 03 01 11 00 02 11 01 03 11 01")),
        Triple("jpeg without a size", "None", hex("FFD8 FFE00010 4A46494600 0101 00 0001 0001 0000 FFDA 000C 03 01 00 02 11 03 11 00 3F 00") + ByteArray(40)),
        Triple("png without any width", "None", hex("89504E470D0A1A0A 0000000D 49484452 00000000 000000C8 08 06 00 00 00 00000000")),
        Triple("text", "None", "this is a text and no picture, whatever its name says about it".toByteArray()),
        Triple("a video", "None", box("ftyp", "isom".toByteArray(), ByteArray(16)) + box("moov", ByteArray(40))),
    )

    private fun say(bytes: ByteArray, length: Int = bytes.size) = when (val answer = PictureHead.read(bytes, length)) {
        is PictureHead.Answer.Known -> answer.head.run { "${width}x$height $orientation" }
        else -> "$answer"
    }

    @Test
    fun `every format says how large it is`() = formats.forEach { (name, expected, bytes) -> assertEquals(name, expected, say(bytes)) }

    @Test
    fun `half of a head is no answer yet, and never a wrong one`() = formats.forEach { (name, expected, bytes) ->
        for (length in bytes.indices) {
            // "None" would be the end of it, and the rest of the file is never looked at.
            val early = say(bytes, length)
            assertTrue("$name, only $length bytes: $early", early == "More" || early == expected)
        }
    }

    @Test
    fun `nothing that is broken ends in an exception`() {
        val random = Random(7)
        for ((_, _, bytes) in formats) {
            repeat(20_000) {
                val broken = bytes.copyOf()
                repeat(random.nextInt(1, 6)) { broken[random.nextInt(broken.size)] = random.nextInt().toByte() }
                PictureHead.read(broken, random.nextInt(broken.size + 1))
            }
        }
    }

    @Test
    fun `the number of pixels does not overflow`() {
        assertEquals(3_600_000_000, PictureHead(60_000, 60_000).pixels)
    }
}
