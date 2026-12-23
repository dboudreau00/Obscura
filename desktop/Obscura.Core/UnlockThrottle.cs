namespace Obscura.Core;

/// <summary>
/// Slows down repeated wrong passwords. The counterpart of <c>throttle.ts</c>.
///
/// It is worth being exact about what this does. It does nothing for a stolen copy of the vault: whoever has one
/// tries passwords on their own hardware and never calls this code. It does defend the computer someone is sitting
/// at, where Argon2id alone still allows thousands of guesses an hour, and this leaves a handful.
///
/// In memory only. Written down, it would be a lock that the owner cannot lift by restarting, and an attacker can by
/// deleting a file.
/// </summary>
public sealed class UnlockThrottle(TimeProvider? clock = null)
{
    /// <summary>Attempts at full speed before the waiting starts. Typos are normal.</summary>
    private const int FreeAttempts = 3;

    private static readonly TimeSpan First = TimeSpan.FromSeconds(1);

    /// <summary>Beyond a minute people stop waiting and go to find the phrase.</summary>
    private static readonly TimeSpan Longest = TimeSpan.FromMinutes(1);

    private readonly TimeProvider _clock = clock ?? TimeProvider.System;
    private int _failures;
    private long _blockedFrom;
    private TimeSpan _delay;

    /// <summary>How long the next attempt has to wait, or zero.</summary>
    public TimeSpan Remaining
    {
        get
        {
            var left = _delay - _clock.GetElapsedTime(_blockedFrom);
            return left > TimeSpan.Zero ? left : TimeSpan.Zero;
        }
    }

    /// <summary>One second after the fourth failure, then twice as long each time, up to a minute.</summary>
    public void RecordFailure()
    {
        _failures++;
        var doublings = _failures - FreeAttempts - 1;
        _delay = doublings < 0 ? TimeSpan.Zero
            : doublings > 6 ? Longest
            : TimeSpan.FromTicks(Math.Min(Longest.Ticks, First.Ticks << doublings));
        _blockedFrom = _clock.GetTimestamp();
    }

    public void RecordSuccess()
    {
        _failures = 0;
        _delay = TimeSpan.Zero;
    }
}
