package dev.obscura.crypto

/**
 * Slows down repeated wrong passwords. The counterpart of `throttle.ts`.
 *
 * It is worth being exact about what this does. It does nothing for a stolen copy of the vault: whoever has one tries
 * passwords on their own hardware and never calls this code. It does defend the phone someone is holding, where
 * Argon2id alone still allows thousands of guesses an hour, and this leaves a handful.
 *
 * In memory only. Written down, it would be a lock that the owner cannot lift by restarting the app.
 *
 * [clock] gives milliseconds that only ever go forward.
 */
class UnlockThrottle(private val clock: () -> Long) {
    private var failures = 0
    private var blockedUntil = 0L

    /** Milliseconds the next attempt has to wait, or zero. */
    @get:Synchronized
    val remainingMs: Long get() = maxOf(0, blockedUntil - clock())

    /** One second after the fourth failure, then twice as long each time, up to a minute. */
    @Synchronized
    fun recordFailure() {
        failures++
        val doublings = failures - FREE_ATTEMPTS - 1
        val delay = when {
            doublings < 0 -> 0
            doublings > 6 -> LONGEST_MS
            else -> minOf(LONGEST_MS, FIRST_MS shl doublings)
        }
        blockedUntil = clock() + delay
    }

    @Synchronized
    fun recordSuccess() {
        failures = 0
        blockedUntil = 0
    }

    private companion object {
        /** Attempts at full speed before the waiting starts. Typos are normal. */
        const val FREE_ATTEMPTS = 3
        const val FIRST_MS = 1_000L

        /** Beyond a minute people stop waiting and go to find the phrase. */
        const val LONGEST_MS = 60_000L
    }
}
