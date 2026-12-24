package dev.obscura.crypto

import org.junit.Assert.assertEquals
import org.junit.Test

class UnlockThrottleTest {
    private var now = 3_600_000L
    private val throttle = UnlockThrottle { now }

    @Test
    fun `three attempts are free, then the wait doubles up to a minute`() {
        val waits = List(12) { throttle.recordFailure(); throttle.remainingMs / 1000 }
        assertEquals(listOf<Long>(0, 0, 0, 1, 2, 4, 8, 16, 32, 60, 60, 60), waits)
        now += 45_000
        assertEquals(15_000, throttle.remainingMs)
        now += 45_000
        assertEquals(0, throttle.remainingMs)
    }

    @Test
    fun `the right password starts it over`() {
        repeat(6) { throttle.recordFailure() }
        throttle.recordSuccess()
        assertEquals(0, throttle.remainingMs)
        throttle.recordFailure()
        assertEquals(0, throttle.remainingMs)
    }
}
