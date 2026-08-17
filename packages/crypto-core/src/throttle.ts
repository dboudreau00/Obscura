/**
 * Throttling repeated unlock attempts.
 *
 * ## What this defends, and what it does not
 *
 * It is worth being exact, because throttling is the thing people reach for when they hear "brute
 * force" and it is the wrong tool for most of this threat model.
 *
 * **It does nothing for a stolen file.** Once someone holds a copy of your vault manifest or a key
 * backup, they attack it offline at their hardware's speed. No counter here is in their way — they
 * are not calling this code. The only defence there is the cost of a single guess, which is why the
 * key backup is sealed under {@link ARGON2_EXPORT} at 512 MiB rather than the vault's interactive
 * 64 MiB. See `exporter.ts`.
 *
 * **It does defend the device in someone's hand.** An unlocked laptop, a borrowed phone, a
 * colleague at your desk: an attacker typing guesses into the real app. Argon2id already makes that
 * slow — a few attempts per second at best — but a few per second is thousands per hour, which is
 * plenty for a weak password. Backing off turns that into a handful per hour.
 *
 * The delays are per-vault and in memory only. Persisting them would mean a lockout an attacker
 * could clear by reinstalling, and a lockout the *owner* could not clear by restarting — the wrong
 * trade in both directions.
 */

/** Attempts allowed at full speed before backoff starts. Typos are normal; three of them are free. */
const FREE_ATTEMPTS = 3;

/** Doubling from one second, capped. Beyond a minute people stop waiting and go find the phrase. */
const BASE_DELAY_MS = 1000;
const MAX_DELAY_MS = 60_000;

export interface ThrottleState {
  failures: number;
  /** Epoch ms before which the next attempt is refused. */
  blockedUntil: number;
}

export function newThrottleState(): ThrottleState {
  return { failures: 0, blockedUntil: 0 };
}

/** Milliseconds a caller must wait before its next attempt, or 0. */
export function throttleDelayRemaining(state: ThrottleState, now = Date.now()): number {
  return Math.max(0, state.blockedUntil - now);
}

/**
 * Record a failed attempt and return how long the next one must wait.
 *
 * Exponential from the fourth failure: 1s, 2s, 4s … capped at a minute.
 */
export function recordFailure(state: ThrottleState, now = Date.now()): number {
  state.failures += 1;
  if (state.failures <= FREE_ATTEMPTS) {
    state.blockedUntil = 0;
    return 0;
  }
  const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (state.failures - FREE_ATTEMPTS - 1));
  state.blockedUntil = now + delay;
  return delay;
}

/** A successful unlock clears the record. */
export function recordSuccess(state: ThrottleState): void {
  state.failures = 0;
  state.blockedUntil = 0;
}

/** Human-readable wait, for a message that has to explain why nothing happened. */
export function describeDelay(ms: number): string {
  if (ms <= 0) return "";
  const seconds = Math.ceil(ms / 1000);
  if (seconds < 60) return `${seconds} second${seconds === 1 ? "" : "s"}`;
  return "a minute";
}
