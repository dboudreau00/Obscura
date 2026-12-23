using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;

namespace Obscura.Core;

/// <summary>Why a phrase was rejected. Mirrors <c>PhraseError.reason</c> on the TypeScript side.</summary>
public enum PhraseReason
{
    Length,
    Word,
    Checksum,
}

public sealed record WordProblem(int Index, string Word, string? Suggestion);

public sealed class PhraseException(string message, PhraseReason reason, IReadOnlyList<WordProblem>? problems = null)
    : ObscuraException(message)
{
    public PhraseReason Reason { get; } = reason;
    public IReadOnlyList<WordProblem> Problems { get; } = problems ?? [];
}

/// <summary>
/// Recovery phrase — 24 words carrying the vault's 256-bit recovery secret.
///
/// The C# half of <c>packages/crypto-core/src/mnemonic.ts</c>. It must agree with it exactly: a
/// phrase written down on a phone is expected to open that vault on a desktop months later, and the
/// day someone reaches for it is the day they have already lost the password.
///
/// This is a rendering of the existing recovery secret, not a new key type — nothing in the vault
/// format changes to support it. The encoding is BIP-39 (English, 24 words, 256 bits of entropy plus
/// an 8-bit SHA-256 checksum).
/// </summary>
public static partial class RecoveryPhrase
{
    public const int EntropyBytes = 32;
    public const int WordCount = 24;

    /// <summary>Shortest abbreviation accepted. The list guarantees four letters are unambiguous.</summary>
    private const int MinPrefix = 4;

    public static string SourceSha256 => Wordlist.SourceSha256;
    public static IReadOnlyList<string> Words => Wordlist.Words;

    [GeneratedRegex("[^a-z]+")]
    private static partial Regex NonLetters();

    /// <summary>
    /// Normalise a phrase for comparison and lookup.
    ///
    /// NFKD before lowercasing, because a phrase pasted out of a PDF or a password manager can carry
    /// composed characters and non-breaking spaces; every kind of whitespace and punctuation
    /// collapses, because people paste phrases out of numbered lists.
    /// </summary>
    public static string Normalize(string phrase) =>
        NonLetters().Replace(phrase.Normalize(NormalizationForm.FormKD).ToLowerInvariant(), " ").Trim();

    public static IReadOnlyList<string> Split(string phrase)
    {
        var normalized = Normalize(phrase);
        return normalized.Length == 0 ? [] : normalized.Split(' ');
    }

    /// <summary>
    /// Resolve one typed token to a wordlist index, or null.
    ///
    /// Exact matches win outright; only then are abbreviations considered, and only at four letters
    /// or more. "act" is a word in its own right <i>and</i> the start of action, actor, actress and
    /// actual, so a shorter prefix rule would make two different words interchangeable at unlock.
    /// </summary>
    public static int? ResolveWord(string token)
    {
        if (Wordlist.Index.TryGetValue(token, out var exact)) return exact;
        if (token.Length < MinPrefix) return null;

        var found = -1;
        for (var i = 0; i < Wordlist.Words.Count; i++)
        {
            if (!Wordlist.Words[i].StartsWith(token, StringComparison.Ordinal)) continue;
            if (found >= 0) return null;
            found = i;
        }
        return found >= 0 ? found : null;
    }

    /// <summary>
    /// The single most likely word a user meant, or null when it is not obvious.
    ///
    /// One edit only, and only when exactly one candidate is that close. Offering five guesses for a
    /// secret nobody can reset is worse than offering none: it invites picking the wrong one.
    /// </summary>
    public static string? SuggestWord(string token)
    {
        string? candidate = null;
        foreach (var word in Wordlist.Words)
        {
            if (Math.Abs(word.Length - token.Length) > 1) continue;
            if (!WithinOneEdit(token, word)) continue;
            if (candidate is not null) return null;
            candidate = word;
        }
        return candidate;
    }

    private static bool WithinOneEdit(string a, string b)
    {
        if (a == b) return true;
        var (shorter, longer) = a.Length <= b.Length ? (a, b) : (b, a);
        if (longer.Length - shorter.Length > 1) return false;

        var i = 0;
        var j = 0;
        var edits = 0;
        while (i < shorter.Length && j < longer.Length)
        {
            if (shorter[i] == longer[j])
            {
                i++;
                j++;
                continue;
            }
            if (++edits > 1) return false;
            if (shorter.Length == longer.Length) i++;
            j++;
        }
        return edits + (longer.Length - j) + (shorter.Length - i) <= 1;
    }

    private static int ChecksumByte(byte[] entropy) => SHA256.HashData(entropy)[0];

    /// <summary>32 bytes of recovery secret to the 24 words that encode it.</summary>
    public static string Encode(byte[] secret)
    {
        if (secret.Length != EntropyBytes)
        {
            throw new ObscuraException($"a recovery phrase encodes exactly {EntropyBytes} bytes");
        }

        var bytes = new byte[EntropyBytes + 1];
        Buffer.BlockCopy(secret, 0, bytes, 0, EntropyBytes);
        bytes[EntropyBytes] = (byte)ChecksumByte(secret);

        var words = new List<string>(WordCount);
        var accumulator = 0;
        var bits = 0;
        foreach (var b in bytes)
        {
            accumulator = (accumulator << 8) | b;
            bits += 8;
            while (bits >= 11)
            {
                words.Add(Wordlist.Words[(accumulator >> (bits - 11)) & 0x7ff]);
                bits -= 11;
            }
        }
        return string.Join(' ', words);
    }

    /// <summary>
    /// The 24 words back to 32 bytes.
    ///
    /// Throws <see cref="PhraseException"/> carrying the position of each unreadable word, so the UI
    /// can mark the box that is wrong rather than rejecting the whole phrase.
    /// </summary>
    public static byte[] Decode(string phrase)
    {
        var tokens = Split(phrase);
        if (tokens.Count != WordCount)
        {
            throw new PhraseException(
                $"A recovery phrase is {WordCount} words, and this one has {tokens.Count}.", PhraseReason.Length);
        }

        var indices = new List<int>(WordCount);
        var problems = new List<WordProblem>();
        for (var i = 0; i < tokens.Count; i++)
        {
            var resolved = ResolveWord(tokens[i]);
            if (resolved is null) problems.Add(new WordProblem(i, tokens[i], SuggestWord(tokens[i])));
            else indices.Add(resolved.Value);
        }
        if (problems.Count > 0)
        {
            var list = string.Join(", ", problems.Select(p => $"#{p.Index + 1} \"{p.Word}\""));
            throw new PhraseException($"Not a recovery word: {list}", PhraseReason.Word, problems);
        }

        var bytes = new byte[EntropyBytes + 1];
        var accumulator = 0;
        var bits = 0;
        var at = 0;
        foreach (var value in indices)
        {
            accumulator = (accumulator << 11) | value;
            bits += 11;
            while (bits >= 8)
            {
                bytes[at++] = (byte)((accumulator >> (bits - 8)) & 0xff);
                bits -= 8;
            }
        }

        var secret = bytes[..EntropyBytes];
        if (bytes[EntropyBytes] != ChecksumByte(secret))
        {
            // Every single-word and adjacent-swap error lands here with probability 255/256. The
            // message says which fact is actionable: the words are all real, so what is wrong is
            // which ones or in what order.
            CryptographicOperations.ZeroMemory(secret);
            throw new PhraseException(
                "The words are all real, but together they do not check out. One is wrong or out of order.",
                PhraseReason.Checksum);
        }
        return secret;
    }

    /// <summary>True if the phrase decodes cleanly. For live validation while typing.</summary>
    public static bool IsValid(string phrase)
    {
        try
        {
            CryptographicOperations.ZeroMemory(Decode(phrase));
            return true;
        }
        catch (ObscuraException)
        {
            return false;
        }
    }

    /// <summary>
    /// A short, non-secret check value.
    ///
    /// Two bytes of a domain-separated hash: enough to compare what is on paper against what the app
    /// shows, far too little to attack a 256-bit secret. Derived through a hash so it reveals no bit
    /// of the secret itself.
    /// </summary>
    public static string Fingerprint(byte[] secret) =>
        Enc.ToHex(SHA256.HashData(Enc.Concat(Enc.Utf8("obscura/v1/phrase-fingerprint"), secret)).AsSpan(0, 2))
            .ToUpperInvariant();

    /// <summary>The same secret as a Crockford base32 string, grouped in fives.</summary>
    public static string ToShortCode(byte[] secret) => Enc.ToRecoveryCode(secret);

    /// <summary>Generate a fresh phrase and the secret it encodes. The caller wraps the secret.</summary>
    public static (string Phrase, byte[] Secret) Generate()
    {
        var secret = ObscuraCrypto.RandomBytes(EntropyBytes);
        return (Encode(secret), secret);
    }

    /// <summary>
    /// Word positions to quiz the user on.
    ///
    /// Confirming a phrase by asking for the whole thing back trains people to copy and paste it,
    /// which defeats the point; three positions prove it was actually written down.
    /// </summary>
    public static IReadOnlyList<int> ConfirmationPositions(int count)
    {
        var wanted = Math.Clamp(count, 0, WordCount);
        var chosen = new HashSet<int>();
        // Redraw rather than cycling a fixed buffer: a buffer that happened to hold only duplicate
        // positions would spin forever, and "unlikely" is not a termination argument.
        while (chosen.Count < wanted)
        {
            foreach (var b in ObscuraCrypto.RandomBytes(16))
            {
                chosen.Add(b % WordCount);
                if (chosen.Count == wanted) break;
            }
        }
        return chosen.Order().ToList();
    }
}
