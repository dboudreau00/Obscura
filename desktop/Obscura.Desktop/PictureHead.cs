using System.Buffers.Binary;

namespace Obscura.Desktop;

/// <summary>
/// What a picture says about itself in the first bytes of its file: how large it is and which way up.
///
/// Asked before anything is decoded. A file of a few kilobytes can claim to be 60,000 pixels wide and high, and whoever
/// believes it needs fourteen gigabytes. The name does not count either: many things are called ".jpg".
/// </summary>
/// <param name="Width">As it is stored, before it is turned.</param>
/// <param name="Orientation">What the camera has noted, from 1 to 8. From 5 on the picture lies on its side.</param>
internal sealed record PictureHead(int Width, int Height, int Orientation = 1)
{
    public long Pixels => (long)Width * Height;

    public bool OnItsSide => Orientation >= 5;

    /// <summary>
    /// Read the head from the first bytes. Null when this is no picture that is known here. <paramref name="more"/> is
    /// set when the answer lies further down in the file.
    /// </summary>
    public static PictureHead? Read(ReadOnlySpan<byte> bytes, out bool more)
    {
        more = false;
        if (bytes.Length < 32)
        {
            more = true;
            return null;
        }
        if (bytes is [0xFF, 0xD8, ..]) return Jpeg(bytes, out more);
        if (bytes.StartsWith((ReadOnlySpan<byte>)[0x89, (byte)'P', (byte)'N', (byte)'G', 13, 10, 26, 10]))
        {
            return bytes.Slice(12, 4).SequenceEqual("IHDR"u8) ? Of(BinaryPrimitives.ReadUInt32BigEndian(bytes[16..]), BinaryPrimitives.ReadUInt32BigEndian(bytes[20..])) : null;
        }
        if (bytes.StartsWith("GIF87a"u8) || bytes.StartsWith("GIF89a"u8)) return Gif(bytes, out more);
        if (bytes.StartsWith("RIFF"u8) && bytes.Slice(8, 4).SequenceEqual("WEBP"u8)) return Webp(bytes);
        if (bytes.StartsWith("BM"u8))
        {
            return BinaryPrimitives.ReadUInt32LittleEndian(bytes[14..]) == 12
                ? Of(BinaryPrimitives.ReadUInt16LittleEndian(bytes[18..]), BinaryPrimitives.ReadUInt16LittleEndian(bytes[20..]))
                : Of(Math.Abs((long)BinaryPrimitives.ReadInt32LittleEndian(bytes[18..])), Math.Abs((long)BinaryPrimitives.ReadInt32LittleEndian(bytes[22..])));
        }
        if (bytes.Slice(4, 4).SequenceEqual("ftyp"u8)) return Boxes(bytes, out more);
        return null;
    }

    /// <summary>A picture without any width or height is none.</summary>
    private static PictureHead? Of(long width, long height, int orientation = 1) =>
        width is > 0 and <= int.MaxValue && height is > 0 and <= int.MaxValue ? new PictureHead((int)width, (int)height, orientation) : null;

    /// <summary>One segment after the other, until the one that has the size in it.</summary>
    private static PictureHead? Jpeg(ReadOnlySpan<byte> bytes, out bool more)
    {
        more = false;
        var orientation = 1;
        for (var at = 2; ;)
        {
            if (at + 9 > bytes.Length)
            {
                more = true;
                return null;
            }
            if (bytes[at] != 0xFF) return null;
            var marker = bytes[at + 1];
            if (marker == 0xFF)
            {
                at++; // padding
                continue;
            }
            int length = BinaryPrimitives.ReadUInt16BigEndian(bytes[(at + 2)..]);
            // The end, or the picture itself, and no size before it.
            if (length < 2 || marker is 0xD9 or 0xDA) return null;
            if (marker is >= 0xC0 and <= 0xCF and not (0xC4 or 0xC8 or 0xCC))
            {
                return Of(BinaryPrimitives.ReadUInt16BigEndian(bytes[(at + 7)..]), BinaryPrimitives.ReadUInt16BigEndian(bytes[(at + 5)..]), orientation);
            }
            if (marker == 0xE1)
            {
                if (at + 2 + length > bytes.Length)
                {
                    more = true;
                    return null;
                }
                var segment = bytes.Slice(at + 4, length - 2);
                if (segment.StartsWith("Exif\0\0"u8)) orientation = OrientationIn(segment[6..]);
            }
            at += 2 + length;
        }
    }

    private static int OrientationIn(ReadOnlySpan<byte> exif)
    {
        if (exif.Length < 8) return 1;
        var little = exif[0] == 'I';
        int Short(ReadOnlySpan<byte> from) => little ? BinaryPrimitives.ReadUInt16LittleEndian(from) : BinaryPrimitives.ReadUInt16BigEndian(from);
        var directory = little ? BinaryPrimitives.ReadUInt32LittleEndian(exif[4..]) : BinaryPrimitives.ReadUInt32BigEndian(exif[4..]);
        if (directory + 2 > exif.Length) return 1;
        var entries = Short(exif[(int)directory..]);
        for (int i = 0, at = (int)directory + 2; i < entries && at + 12 <= exif.Length; i++, at += 12)
        {
            if (Short(exif[at..]) == 0x0112) return Short(exif[(at + 8)..]) is >= 1 and <= 8 and var value ? value : 1;
        }
        return 1;
    }

    /// <summary>The first frame can be larger than the whole picture says it is, and a decoder makes room for that.</summary>
    private static PictureHead? Gif(ReadOnlySpan<byte> bytes, out bool more)
    {
        more = false;
        int width = BinaryPrimitives.ReadUInt16LittleEndian(bytes[6..]), height = BinaryPrimitives.ReadUInt16LittleEndian(bytes[8..]);
        var colours = bytes[10];
        for (var at = 13 + ((colours & 0x80) != 0 ? 3 << ((colours & 7) + 1) : 0); ;)
        {
            if (at + 10 > bytes.Length)
            {
                more = true;
                return null;
            }
            if (bytes[at] == 0x2C)
            {
                return Of(
                    Math.Max(width, BinaryPrimitives.ReadUInt16LittleEndian(bytes[(at + 1)..]) + BinaryPrimitives.ReadUInt16LittleEndian(bytes[(at + 5)..])),
                    Math.Max(height, BinaryPrimitives.ReadUInt16LittleEndian(bytes[(at + 3)..]) + BinaryPrimitives.ReadUInt16LittleEndian(bytes[(at + 7)..])));
            }
            if (bytes[at] != 0x21) return null;
            for (at += 2; ;)
            {
                if (at >= bytes.Length)
                {
                    more = true;
                    return null;
                }
                int length = bytes[at];
                at += 1 + length;
                if (length == 0) break;
            }
        }
    }

    private static PictureHead? Webp(ReadOnlySpan<byte> bytes)
    {
        static int Three(ReadOnlySpan<byte> from) => from[0] | from[1] << 8 | from[2] << 16;
        var kind = bytes.Slice(12, 4);
        if (kind.SequenceEqual("VP8X"u8)) return Of(1 + Three(bytes[24..]), 1 + Three(bytes[27..]));
        if (kind.SequenceEqual("VP8 "u8)) return Of(BinaryPrimitives.ReadUInt16LittleEndian(bytes[26..]) & 0x3FFF, BinaryPrimitives.ReadUInt16LittleEndian(bytes[28..]) & 0x3FFF);
        if (!kind.SequenceEqual("VP8L"u8)) return null;
        var bits = BinaryPrimitives.ReadUInt32LittleEndian(bytes[21..]);
        return Of(1 + (bits & 0x3FFF), 1 + (bits >> 14 & 0x3FFF));
    }

    /// <summary>AVIF and HEIC are files of boxes in boxes. Several of them can say how large something is, and the largest counts.</summary>
    private static PictureHead? Boxes(ReadOnlySpan<byte> bytes, out bool more)
    {
        PictureHead? largest = null;
        var cut = false;
        void Look(ReadOnlySpan<byte> all, int from, int to, string inside)
        {
            var at = from;
            while (at + 8 <= to)
            {
                long length = BinaryPrimitives.ReadUInt32BigEndian(all[at..]);
                // To the end of the file, or a length of 64 bits. Neither has the answer in it.
                if (length < 8) return;
                if (at + length > all.Length)
                {
                    cut = true;
                    return;
                }
                var name = System.Text.Encoding.ASCII.GetString(all.Slice(at + 4, 4));
                var end = (int)(at + length);
                if (name == "ispe" && length >= 20 && Of(BinaryPrimitives.ReadUInt32BigEndian(all[(at + 12)..]), BinaryPrimitives.ReadUInt32BigEndian(all[(at + 16)..])) is { } head
                    && head.Pixels > (largest?.Pixels ?? 0))
                {
                    largest = head;
                }
                if (name == "meta") Look(all, at + 12, end, name);
                if ((name, inside) is ("iprp", "meta") or ("ipco", "iprp")) Look(all, at + 8, end, name);
                at = end;
            }
            // Not even the beginning of the next one is there yet.
            if (at < all.Length && to == all.Length) cut = true;
        }
        Look(bytes, 0, bytes.Length, "");
        more = largest is null && cut;
        return largest;
    }
}
