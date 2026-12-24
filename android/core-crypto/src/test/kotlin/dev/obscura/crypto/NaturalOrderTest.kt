package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.sign
import kotlin.random.Random

class NaturalOrderTest {

    @Test
    fun `numbers count as numbers and capitals do not matter`() {
        val expected = listOf("", "2.jpg", "10.jpg", "a", "IMG_2.jpg", "img_10.jpg", "IMG_10 (2).jpg", "Zoo", "écran")
        // The space comes before the dot, so a copy stands before the first one.
        val sorted = expected.shuffled(Random(3)).sortedWith(NaturalOrder)
        assertEquals(listOf("", "2.jpg", "10.jpg", "a", "IMG_2.jpg", "IMG_10 (2).jpg", "img_10.jpg", "Zoo", "écran"), sorted)
        assertTrue("longer than any integer", NaturalOrder.compare("99999999999999999999", "100000000000000000000") < 0)
        assertEquals(0, NaturalOrder.compare("a01", "A1"))
    }

    @Test
    fun `it is an order at all, or sorting a folder would end the app`() {
        val random = Random(7)
        val names = List(60) { String(CharArray(random.nextInt(5)) { "019aB .".random(random) }) }
        for (a in names) for (b in names) {
            val order = NaturalOrder.compare(a, b).sign
            assertEquals("$a|$b", order, -NaturalOrder.compare(b, a).sign)
            for (c in names) if (order <= 0 && NaturalOrder.compare(b, c) <= 0) assertTrue("$a|$b|$c", NaturalOrder.compare(a, c) <= 0)
        }
    }
}
