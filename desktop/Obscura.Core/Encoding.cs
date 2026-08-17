using System.Text;

namespace Obscura.Core;

/// <summary>
/// Byte and string encodings used by OBSCURA-1.
///
/// Every one of these has a counterpart in <c>packages/crypto-core/src/encoding.ts</c> and
/// <c>ObscuraCrypto.kt</c>. They look trivial and they are exactly where a third implementation
/// goes wrong: base64url that emits padding, base32 that uses the wrong alphabet, or a big-endian
/// integer written little-endian will all produce a vault that opens on one platform and not on
/// another, with no error that points at the cause.
/// </summary>
public static class Enc
{
    private const string Base32Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

    /// <summary>Crockford Base32: no I, L, O or U, chosen so a handwritten copy survives.</summary>
    private const string CrockfordAlphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

    public static byte[] Utf8(string value) => Encoding.UTF8.GetBytes(value);

    public static string FromUtf8(ReadOnlySpan<byte> value) => Encoding.UTF8.GetString(value);

    public static byte[] Concat(params byte[][] parts)
    {
        var total = 0;
        foreach (var part in parts) total += part.Length;
        var output = new byte[total];
        var at = 0;
        foreach (var part in parts)
        {
            Buffer.BlockCopy(part, 0, output, at, part.Length);
            at += part.Length;
        }
        return output;
    }

    public static string ToHex(ReadOnlySpan<byte> value) => Convert.ToHexStringLower(value);

    public static byte[] FromHex(string value) => Convert.FromHexString(value);

    /// <summary>Unpadded base64url (RFC 4648 §5). '/' and '+' are hostile to path handling.</summary>
    public static string ToB64U(ReadOnlySpan<byte> value) =>
        Convert.ToBase64String(value).Replace('+', '-').Replace('/', '_').TrimEnd('=');

    public static byte[] FromB64U(string value)
    {
        var padded = value.Replace('-', '+').Replace('_', '/');
        return Convert.FromBase64String(padded.PadRight(padded.Length + (4 - padded.Length % 4) % 4, '='));
    }

    /// <summary>Standard RFC 4648 Base32, uppercase, unpadded. Used for directory path hashes.</summary>
    public static string ToBase32(ReadOnlySpan<byte> value)
    {
        var output = new StringBuilder();
        var bits = 0;
        var accumulator = 0;
        foreach (var b in value)
        {
            accumulator = (accumulator << 8) | b;
            bits += 8;
            while (bits >= 5)
            {
                output.Append(Base32Alphabet[(accumulator >> (bits - 5)) & 31]);
                bits -= 5;
            }
        }
        if (bits > 0) output.Append(Base32Alphabet[(accumulator << (5 - bits)) & 31]);
        return output.ToString();
    }

    /// <summary>Crockford Base32 in groups of five, for a code someone has to read back.</summary>
    public static string ToRecoveryCode(ReadOnlySpan<byte> value)
    {
        var output = new StringBuilder();
        var bits = 0;
        var accumulator = 0;
        foreach (var b in value)
        {
            accumulator = (accumulator << 8) | b;
            bits += 8;
            while (bits >= 5)
            {
                output.Append(CrockfordAlphabet[(accumulator >> (bits - 5)) & 31]);
                bits -= 5;
            }
        }
        if (bits > 0) output.Append(CrockfordAlphabet[(accumulator << (5 - bits)) & 31]);

        var raw = output.ToString();
        var grouped = new StringBuilder();
        for (var i = 0; i < raw.Length; i += 5)
        {
            if (i > 0) grouped.Append('-');
            grouped.Append(raw.AsSpan(i, Math.Min(5, raw.Length - i)));
        }
        return grouped.ToString();
    }

    /// <summary>Inverse of <see cref="ToRecoveryCode"/>. Tolerates case, spacing, and O/0 and I/L/1.</summary>
    public static byte[] FromRecoveryCode(string code, int byteLength)
    {
        var cleaned = code.ToUpperInvariant()
            .Replace(" ", "").Replace("-", "").Replace("\t", "").Replace("\n", "").Replace("\r", "")
            .Replace('O', '0').Replace('I', '1').Replace('L', '1');

        var output = new byte[byteLength];
        var bits = 0;
        var accumulator = 0;
        var index = 0;
        foreach (var ch in cleaned)
        {
            var digit = CrockfordAlphabet.IndexOf(ch);
            if (digit < 0) throw new ObscuraException($"invalid character in recovery code: {ch}");
            accumulator = (accumulator << 5) | digit;
            bits += 5;
            if (bits < 8) continue;
            if (index >= byteLength) break;
            output[index++] = (byte)((accumulator >> (bits - 8)) & 0xff);
            bits -= 8;
        }
        if (index != byteLength) throw new ObscuraException("recovery code is the wrong length");
        return output;
    }

    // Big-endian throughout. The format is big-endian; C# is little-endian; every one of these is a
    // place a third implementation silently diverges.

    public static byte[] UInt32Be(uint value) => [(byte)(value >> 24), (byte)(value >> 16), (byte)(value >> 8), (byte)value];

    public static byte[] UInt64Be(ulong value) =>
    [
        (byte)(value >> 56), (byte)(value >> 48), (byte)(value >> 40), (byte)(value >> 32),
        (byte)(value >> 24), (byte)(value >> 16), (byte)(value >> 8), (byte)value,
    ];

    public static uint ReadUInt32Be(ReadOnlySpan<byte> value, int offset) =>
        ((uint)value[offset] << 24) | ((uint)value[offset + 1] << 16) | ((uint)value[offset + 2] << 8) | value[offset + 3];

    public static ulong ReadUInt64Be(ReadOnlySpan<byte> value, int offset)
    {
        ulong result = 0;
        for (var i = 0; i < 8; i++) result = (result << 8) | value[offset + i];
        return result;
    }
}
