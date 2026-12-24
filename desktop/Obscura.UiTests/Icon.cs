using Avalonia;
using Avalonia.Controls;
using Avalonia.Media.Imaging;
using Obscura.Desktop;

namespace Obscura.UiTests;

/// <summary>Draws the app icon from the lock mark, so that the two cannot drift apart.</summary>
internal static class Icon
{
    private static readonly int[] Sizes = [16, 20, 24, 32, 40, 48, 64, 128, 256];

    /// <summary>The part of the 120 by 124 drawing that has ink in it, as a square around its middle.</summary>
    private const double Crop = 104;

    private static byte[] Png(int size)
    {
        var scale = size / Crop;
        var mark = new LockMark { Width = 120 * scale, Height = 124 * scale };
        var canvas = new Canvas { Width = size, Height = size, Children = { mark } };
        Canvas.SetLeft(mark, (Crop / 2 - 60) * scale);
        Canvas.SetTop(mark, (Crop / 2 - 64) * scale);
        canvas.Measure(new Size(size, size));
        canvas.Arrange(new Rect(0, 0, size, size));
        using var bitmap = new RenderTargetBitmap(new PixelSize(size, size));
        bitmap.Render(canvas);
        using var png = new MemoryStream();
        bitmap.Save(png, PngBitmapEncoderOptions.Default);
        return png.ToArray();
    }

    /// <summary>An .ico file is a small directory followed by one PNG per size.</summary>
    public static void Write(string path)
    {
        var images = Sizes.Select(Png).ToList();
        using var file = new BinaryWriter(File.Create(path));
        file.Write((ushort)0);
        file.Write((ushort)1);
        file.Write((ushort)images.Count);
        var offset = 6 + 16 * images.Count;
        for (var i = 0; i < images.Count; i++)
        {
            // Zero stands for 256: the field is one byte.
            file.Write((byte)(Sizes[i] % 256));
            file.Write((byte)(Sizes[i] % 256));
            file.Write((ushort)0);
            file.Write((ushort)1);
            file.Write((ushort)32);
            file.Write(images[i].Length);
            file.Write(offset);
            offset += images[i].Length;
        }
        foreach (var image in images) file.Write(image);
    }
}
