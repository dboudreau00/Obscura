using System.Buffers.Binary;
using System.Text;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Platform;
using Obscura.Core;
using Obscura.Desktop;

namespace Obscura.UiTests;

/// <summary>Photos: the pages that show the whole vault, and the pictures on them.</summary>
internal static partial class Journeys
{
    // ── pictures to test with ────────────────────────────────────────────────

    private static readonly Color[] Corners = [Colors.Red, Colors.Lime, Colors.Blue, Colors.White];

    /// <summary>Four fields: red and green over blue and white. Whoever turns or mirrors it wrongly shows another order.</summary>
    private static WriteableBitmap Fields(int width, int height)
    {
        var bitmap = new WriteableBitmap(new PixelSize(width, height), new Vector(96, 96), PixelFormats.Bgra8888, AlphaFormat.Premul);
        using var place = bitmap.Lock();
        var line = new int[width];
        for (var y = 0; y < height; y++)
        {
            for (var x = 0; x < width; x++) line[x] = unchecked((int)Corners[(y < height / 2 ? 0 : 2) + (x < width / 2 ? 0 : 1)].ToUInt32());
            System.Runtime.InteropServices.Marshal.Copy(line, 0, place.Address + y * place.RowBytes, width);
        }
        return bitmap;
    }

    private static byte[] Encoded(int width, int height, BitmapEncoderOptions options)
    {
        using var bitmap = Fields(width, height);
        using var stream = new MemoryStream();
        bitmap.Save(stream, options);
        return stream.ToArray();
    }

    private static byte[] Png(int width = 64, int height = 48) => Encoded(width, height, PngBitmapEncoderOptions.Default);

    /// <summary>A photo as a camera writes it: the sensor's rows, and a note about how it was held.</summary>
    private static byte[] Jpeg(int width, int height, int orientation)
    {
        var plain = Encoded(width, height, new JpegBitmapEncoderOptions { Quality = 95 });
        byte[] exif = [0xFF, 0xE1, 0, 34, .. "Exif\0\0"u8, .. "MM"u8, 0, 42, 0, 0, 0, 8, 0, 1, 0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, (byte)orientation, 0, 0, 0, 0, 0, 0];
        return [0xFF, 0xD8, .. exif, .. plain.AsSpan(2)];
    }

    /// <summary>A valid picture without anything on it, one bit for a pixel, which makes it small however large it is.</summary>
    private static byte[] Blank(int width, int height)
    {
        static byte[] Part(string name, byte[] content)
        {
            byte[] body = [.. Encoding.ASCII.GetBytes(name), .. content];
            var sum = uint.MaxValue;
            foreach (var next in body)
            {
                sum ^= next;
                for (var bit = 0; bit < 8; bit++) sum = (sum & 1) != 0 ? sum >> 1 ^ 0xEDB88320 : sum >> 1;
            }
            var part = new byte[body.Length + 8];
            BinaryPrimitives.WriteInt32BigEndian(part, content.Length);
            body.CopyTo(part, 4);
            BinaryPrimitives.WriteUInt32BigEndian(part.AsSpan(4 + body.Length), ~sum);
            return part;
        }
        var head = new byte[13];
        BinaryPrimitives.WriteInt32BigEndian(head, width);
        BinaryPrimitives.WriteInt32BigEndian(head.AsSpan(4), height);
        head[8] = 1;
        using var packed = new MemoryStream();
        using (var pack = new System.IO.Compression.ZLibStream(packed, System.IO.Compression.CompressionLevel.Fastest, leaveOpen: true))
        {
            var line = new byte[1 + (width + 7) / 8];
            for (var y = 0; y < height; y++) pack.Write(line);
        }
        return [0x89, .. "PNG\r\n"u8, 0x1A, 0x0A, .. Part("IHDR", head), .. Part("IDAT", packed.ToArray()), .. Part("IEND", [])];
    }

    /// <summary>The colors of the four corners, as they are seen: top left, top right, bottom left, bottom right.</summary>
    private static string CornersOf(Bitmap bitmap)
    {
        var size = bitmap.PixelSize;
        string At(int x, int y)
        {
            var pixel = new byte[4];
            var pinned = System.Runtime.InteropServices.GCHandle.Alloc(pixel, System.Runtime.InteropServices.GCHandleType.Pinned);
            bitmap.CopyPixels(new PixelRect(x, y, 1, 1), pinned.AddrOfPinnedObject(), 4, 4);
            pinned.Free();
            // Whatever order the platform keeps them in, these four cannot be confused.
            var bright = bitmap.Format == PixelFormats.Rgba8888 ? (R: pixel[0] > 128, G: pixel[1] > 128, B: pixel[2] > 128) : (R: pixel[2] > 128, G: pixel[1] > 128, B: pixel[0] > 128);
            return bright switch { (true, true, true) => "white", (true, false, false) => "red", (false, true, false) => "green", (false, false, true) => "blue", _ => "?" };
        }
        var (right, bottom) = (size.Width - 1, size.Height - 1);
        return string.Join(' ', At(0, 0), At(right, 0), At(0, bottom), At(right, bottom));
    }

    private static MainWindow.Row RowFor(Vault vault, string path)
    {
        var slash = path.LastIndexOf('/');
        return new MainWindow.Row(vault.List(slash < 0 ? "" : path[..slash]).First(entry => entry.Name == path[(slash + 1)..]), path);
    }

    // ── the index ────────────────────────────────────────────────────────────

    private static async Task WholeVault(Driver app)
    {
        var vault = app.Seed(("Lease.pdf", "1"), ("Papers/Tax/2025.pdf", "2"), ("Papers/note.txt", "3"), ("Films/holiday.mp4", "4"));
        foreach (var path in new[] { "Camera Roll/2025/07/lake.jpg", "Camera Roll/2026/01/snow.jpg", "Papers/scan.png" }) vault.WriteFile(path, Png());
        await app.Start();
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip of photos");
        // As many as fit, which are all three unless the window is narrow.
        Expect("the newest first, and no video", "scan.png | snow.jpg | lake.jpg"[..app.Latest!.Length], app.Latest);
        Expect("with everything further down", "Camera Roll 2 files | Films 1 file | Papers 3 files", app.Counts);
        await app.Pictures();
        await app.Shot("40-latest");
        await app.DoubleClick("Papers");
        Expect("the strip is only at the top", null, app.Latest);
        await app.Until(() => app.Counts == "Tax 1 file", "the count of a folder in a folder");
        await app.Click("Vault");

        await app.Click("View all");
        var thisMonth = DateTime.Now.ToString("MMMM yyyy", System.Globalization.CultureInfo.InvariantCulture);
        Expect("by month: of the folder where it has one, else of the day it was stored",
            $"[{thisMonth}] | scan.png | holiday.mp4 | [January 2026] | snow.jpg | [July 2025] | lake.jpg", app.Rows);
        await app.Pictures();
        await app.Shot("41-photos");
        await app.Select("snow.jpg");
        foreach (var (key, name) in new[] { (Key.Left, "holiday.mp4"), (Key.Left, "scan.png"), (Key.Left, "scan.png"), (Key.Down, "snow.jpg"), (Key.Right, "lake.jpg"), (Key.Right, "lake.jpg"), (Key.Up, "snow.jpg"), (Key.Home, "scan.png"), (Key.End, "lake.jpg") })
        {
            await app.Press(key);
            Expect($"{key}, past the headings", name, app.Chosen);
        }
        await app.Click("Documents");
        Expect("neither photos nor videos, newest first", "note.txt | 2025.pdf | Lease.pdf", app.Rows);
        ExpectText("and where each of them is", "Papers/Tax", app.Screen);
        await app.Shot("42-documents");

        // A change on such a page is on the page at once, and so is the way back.
        await app.Select("note.txt");
        await app.Press(Key.Delete);
        Expect("deleted", "2025.pdf | Lease.pdf", app.Rows);
        await app.Click("Undo");
        Expect("and back", "note.txt | 2025.pdf | Lease.pdf", app.Rows);
        await app.Select("2025.pdf");
        await app.Click("Rename");
        await app.Type("Name", "Tax 2025.pdf");
        await app.Press(Key.Enter);
        Expect("renamed where it is", "note.txt | Tax 2025.pdf | Lease.pdf", app.Rows);
        app.Outside().ReadFile("Papers/Tax/Tax 2025.pdf");

        // Two of one name: what is chosen afterwards is the file that was renamed, and not the other one.
        await app.Select("note.txt");
        await app.Click("Rename");
        await app.Type("Name", "Lease.pdf");
        await app.Press(Key.Enter);
        Expect("two of one name", "Lease.pdf | Tax 2025.pdf | Lease.pdf", app.Rows);
        await app.Press(Key.Delete);
        app.Outside().ReadFile("Lease.pdf");
        Expect("the renamed one is in the trash", false, app.Outside().Exists("Papers/Lease.pdf"));
        await app.Click("Undo");

        await app.Click("Photos");
        await app.Select("snow.jpg");
        await app.Select("lake.jpg", add: true);
        ExpectText("two of them", "Save 2 copies", string.Join('|', app.Buttons));
        await app.Click("Delete");
        Expect("gone from the page", $"[{thisMonth}] | scan.png | holiday.mp4", app.Rows);
        await app.Click("Files");
        await app.Until(() => app.Latest == "scan.png", "a strip without what is in the trash");
        Expect("nor are they counted", "Camera Roll 0 files | Films 1 file | Papers 3 files", app.Counts);
        await app.Click("Documents");
        await app.Click("Trash");
        await app.Click("Empty the trash");
        await app.Click("Delete for good");

        // What another device puts into the folder is there after a minute, without a restart.
        app.Outside().WriteFile("Papers/other.jpg", Png());
        await app.Click("Files");
        Expect("not yet", "scan.png", app.Latest);
        app.Clock += TimeSpan.FromSeconds(61);
        await app.Click("Files");
        await app.Until(() => app.Latest == "other.jpg | scan.png", "the photo of the other device");

        // One folder is damaged. That is no reason to have no photos at all.
        var films = Directory.EnumerateFiles(app.VaultFolder, vault.List().First(entry => entry.Name == "Films").StoredName, SearchOption.AllDirectories).Single();
        var bytes = File.ReadAllBytes(films);
        bytes[^1] ^= 1;
        File.WriteAllBytes(films, bytes);
        app.Clock += TimeSpan.FromSeconds(61);
        await app.Click("Photos");
        Expect("the others are there", $"[{thisMonth}] | other.jpg | scan.png", app.Rows);
        Expect("without a word", "", app.Notice);
    }

    // ── choosing ─────────────────────────────────────────────────────────────

    private static async Task Choosing(Driver app)
    {
        var vault = app.Seed(("a.txt", "a"), ("b.txt", "b"), ("c.txt", "c"), ("Folder/d.txt", "d"));
        foreach (var name in new[] { "1.jpg", "2.jpg", "3.jpg" }) vault.WriteFile($"Folder/{name}", Png());
        await app.Start();
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip");

        // The marks add without a key held down. A plain click begins again, in whichever list it is.
        await app.Mark("a.txt");
        await app.Mark("b.txt");
        Expect("two lines", "a.txt | b.txt", app.Chosen);
        await app.MarkPhoto("2.jpg");
        Expect("and a photo", true, app.Chosen.Contains("2.jpg") && app.Chosen.Contains("a.txt"));
        ExpectText("the actions are for all three", "Save 3 copies", string.Join('|', app.Buttons));
        await app.Mark("a.txt");
        Expect("taken out again", false, app.Chosen.Contains("a.txt"));
        await app.Select("c.txt");
        Expect("one line, and nothing else", "c.txt", app.Chosen);
        await app.SelectPhoto("3.jpg");
        Expect("one photo, and nothing else", "3.jpg", app.Chosen);
        await app.Select("a.txt", add: true);
        Expect("Ctrl adds across the lists", true, app.Chosen is "3.jpg | a.txt" or "a.txt | 3.jpg");
        await app.Select("b.txt");
        Expect("and is over when it is up again", "b.txt", app.Chosen);
        await app.Mark("b.txt");
        await app.Mark("b.txt");
        Expect("two clicks on a mark are two clicks on a mark, and open nothing", ("b.txt", ""), (app.Chosen, app.Notice));

        // The same menu with the right button, with the dots and with the keyboard.
        await app.Mark("a.txt");
        app.Pickers.Folders.Enqueue(Directory.CreateDirectory(Path.Combine(app.Home, "out")).FullName);
        await app.Menu("a.txt", "Save 2 copies");
        ExpectText("for all that is chosen", "2 files saved", app.Notice);
        await app.Menu("c.txt", "Rename");
        Expect("for another line it is chosen first", "c.txt", app.Chosen);
        await app.Type("Name", "new.txt");
        await app.Press(Key.Enter);
        Expect("renamed", "Folder/ | a.txt | b.txt | new.txt", app.Rows);
        await app.Press(Key.Up);
        Expect("the arrows", "b.txt", app.Chosen);
        await app.Press(Key.Up, RawInputModifiers.Shift);
        Expect("with Shift", "a.txt | b.txt", app.Chosen);
        await app.Press(Key.Enter);
        Expect("Enter needs to know which", "Folder/ | a.txt | b.txt | new.txt", app.Rows);
        await app.Press(Key.A, RawInputModifiers.Control);
        Expect("all that is in the folder, and none of the strip", "Folder/ | a.txt | b.txt | new.txt", app.Chosen);
        await app.Mark("Folder");
        await app.Mark("a.txt");
        await app.Mark("b.txt");
        Expect("one is left", "new.txt", app.Chosen);
        await app.Mark("a.txt");
        await app.Menu("b.txt", "Delete", byDots: true);
        Expect("the dots of a line that is not chosen mean this line", "Folder/ | a.txt | new.txt", app.Rows);
        await app.Select("a.txt");
        await app.MenuByKey("Delete");
        Expect("with the keyboard", "Folder/ | new.txt", app.Rows);

        await app.Select("new.txt");
        await app.Press(Key.Tab, RawInputModifiers.Shift);
        await app.Press(Key.Space);
        Expect("from the files to the folders with one key", "Folder/", app.Chosen);
        await app.Press(Key.Enter);
        Expect("one is clear", "1.jpg | 2.jpg | 3.jpg | d.txt", app.Rows);
        await app.Press(Key.A, RawInputModifiers.Control);
        ExpectText("all of them", "Save 4 copies", string.Join('|', app.Buttons));

        await app.Menu("d.txt", null);
        Expect("an open menu", true, app.HasMenu);
        app.Window.LockWithComputer();
        await app.Settle();
        Expect("is gone when the vault is locked", false, app.HasMenu);
    }

    // ── small pictures ───────────────────────────────────────────────────────

    /// <summary>What the first bytes of each format say. None of it is decoded here, and nothing that is broken may end in an exception.</summary>
    private static void Heads()
    {
        string Head(ReadOnlySpan<byte> bytes) => PictureHead.Read(bytes, out var more) is { } head ? $"{head.Width}x{head.Height} {head.Orientation}" : more ? "more" : "none";
        byte[] Box(string name, params byte[][] content)
        {
            byte[] all = [0, 0, 0, 0, .. Encoding.ASCII.GetBytes(name), .. content.SelectMany(part => part)];
            BinaryPrimitives.WriteInt32BigEndian(all, all.Length);
            return all;
        }
        byte[] Size(int width, int height)
        {
            var both = new byte[8];
            BinaryPrimitives.WriteInt32BigEndian(both, width);
            BinaryPrimitives.WriteInt32BigEndian(both.AsSpan(4), height);
            return both;
        }
        var little = Jpeg(300, 200, 1);
        byte[] intel = [.. "II"u8, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 0x01, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0];
        intel.CopyTo(little.AsSpan(12));
        byte[] avif =
        [
            .. Box("ftyp", "avifavifmif1"u8.ToArray(), new byte[8]),
            .. Box("meta", new byte[4], Box("hdlr", new byte[24]), Box("iprp", Box("ipco", Box("ispe", new byte[4], Size(160, 120)), Box("ispe", new byte[4], Size(4000, 3000))))),
            .. Box("mdat", new byte[64]),
        ];
        // A frame can be larger than the picture says it is, and whoever decodes it makes room for the frame.
        byte[] gif = [.. "GIF89a"u8, 4, 0, 3, 0, 0x80, 0, 0, 1, 2, 3, 4, 5, 6, 0x21, 0xF9, 4, 0, 0, 0, 0, 0, 0x2C, 2, 0, 1, 0, 0x60, 0xEA, 5, 0, 0, 2, 2, 0x44, 1, 0, 0x3B];
        byte[] bitmap = [.. "BM"u8, .. new byte[12], 40, 0, 0, 0, 0x20, 3, 0, 0, 0xA8, 0xFD, 0xFF, 0xFF, .. new byte[30]];
        var formats = new (string Name, string Expected, byte[] Bytes)[]
        {
            ("png", "300x200 1", Png(300, 200)),
            ("jpeg", "300x200 6", Jpeg(300, 200, 6)),
            ("jpeg, the other byte order", "300x200 6", little),
            ("gif", $"{2 + 60_000}x{1 + 5} 1", gif),
            ("bmp, upside down", "800x600 1", bitmap),
            ("webp", "1x1 1", Convert.FromBase64String("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA")),
            ("webp without loss", "1x1 1", Convert.FromBase64String("UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4HAA==")),
            ("webp with extras", "1x1 1", Convert.FromBase64String("UklGRkoAAABXRUJQVlA4WAoAAAAQAAAAAAAAAAAAQUxQSAwAAAARBxAR/Q9ERP8DAABWUDggGAAAABQBAJ0BKgEAAQAAAP4AAA3AAP7mtQAAAA==")),
            ("avif, the largest of its parts", "4000x3000 1", avif),
            ("jpeg with filling between its parts", "300x200 1", [0xFF, 0xD8, 0xFF, 0xFF, .. Jpeg(300, 200, 1).AsSpan(2)]),
            ("text", "none", Enc.Utf8("this is a text and no picture, whatever its name says about it")),
            ("a video", "none", [.. Box("ftyp", "isom"u8.ToArray(), new byte[16]), .. Box("moov", new byte[40])]),
        };
        var random = new Random(7);
        foreach (var (name, expected, bytes) in formats)
        {
            Expect(name, expected, Head(bytes));
            for (var length = 0; length < Math.Min(bytes.Length, 400); length++)
            {
                // "none" would be the end of it, and the rest of the file is never looked at.
                if (Head(bytes.AsSpan(0, length)) is not "more" and var early && early != expected) throw new Failed($"{name}, only {length} bytes of it: {early}");
            }
            for (var i = 0; i < 20_000; i++)
            {
                var broken = bytes.AsSpan(0, Math.Min(bytes.Length, 300)).ToArray();
                for (var j = random.Next(1, 6); j > 0; j--) broken[random.Next(broken.Length)] = (byte)random.Next(256);
                Head(broken.AsSpan(0, random.Next(broken.Length + 1)));
            }
        }
    }

    private static async Task SmallPictures(Driver app)
    {
        Heads();
        var vault = app.Seed();
        var tile = new PixelSize(64, 64);
        var source = new Thumbnails(vault);
        async Task<Thumbnails.Picture?> Make(string path, PixelSize size) => await source.Make(RowFor(vault, path), size, default);

        // As stored: red and green over blue and white. What a camera notes says where each corner belongs.
        string[] expected =
        [
            "red green blue white", "green red white blue", "white blue green red", "blue white red green",
            "red blue green white", "blue red white green", "white green blue red", "green white red blue",
        ];
        for (var orientation = 1; orientation <= 8; orientation++)
        {
            vault.WriteFile($"held {orientation}.jpg", Jpeg(400, 200, orientation));
            var turned = await Make($"held {orientation}.jpg", tile);
            Expect($"held {orientation}", expected[orientation - 1], turned is null ? "nothing" : CornersOf(turned.Bitmap));
            Expect("cut to the tile", tile, turned!.Bitmap.PixelSize);
            using var whole = source.Show(RowFor(vault, $"held {orientation}.jpg"), new PixelSize(100, 100), default);
            Expect("whole, in its own shape", orientation >= 5 ? new PixelSize(50, 100) : new PixelSize(100, 50), whole.PixelSize);
            Expect("and turned as well", expected[orientation - 1], CornersOf(whole));
        }

        foreach (var (name, bytes) in new (string, byte[])[]
        {
            ("small.png", Png(20, 10)), ("wrong name.png", Jpeg(300, 200, 1)),
        }) vault.WriteFile(name, bytes);
        Expect("never made larger than it is", new PixelSize(20, 10), (await Make("small.png", tile))!.Bitmap.PixelSize);
        Expect("what counts is what is in it", "red green blue white", CornersOf((await Make("wrong name.png", tile))!.Bitmap));
        vault.WriteFile("dot.gif", Convert.FromHexString("47494638396101000100800000FF0000000000" + "2C00000000010001000002024401003B"));
        Expect("the first picture of a GIF", "red red red red", CornersOf((await Make("dot.gif", tile))!.Bitmap));
        vault.WriteFile("dot.webp", Convert.FromBase64String("UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA"));
        Expect("a WebP", new PixelSize(1, 1), (await Make("dot.webp", tile))!.Bitmap.PixelSize);

        // Small as a file, and four hundred megabytes for whoever decodes it.
        vault.WriteFile("blank.png", Blank(1000, 800));
        Expect("a blank one of a usual size can be decoded", new PixelSize(64, 64), (await Make("blank.png", tile))?.Bitmap.PixelSize);
        vault.WriteFile("100 megapixels.png", Blank(10_001, 10_000));
        Expect("a picture that is really so large", null, await Make("100 megapixels.png", tile));
        try
        {
            source.Show(RowFor(vault, "100 megapixels.png"), tile, default);
            throw new Failed("it was shown");
        }
        catch (ObscuraException error)
        {
            ExpectText("whoever wants to see it is told", "too large to show here", error.Message);
        }

        // Nothing of this is an error, and nothing of it is tried twice.
        byte[] huge = [.. Png(4, 4)];
        BinaryPrimitives.WriteInt32BigEndian(huge.AsSpan(16), 60_000);
        BinaryPrimitives.WriteInt32BigEndian(huge.AsSpan(20), 60_000);
        var cut = Jpeg(3000, 2000, 1);
        var bad = new Dictionary<string, byte[]>
        {
            ["no picture.jpg"] = Enc.Utf8("this is no picture at all, only some words that somebody has given a wrong name"),
            ["empty.jpg"] = [],
            ["60000 by 60000.png"] = huge,
            ["cut off.jpg"] = cut[..60],
        };
        foreach (var (name, bytes) in bad)
        {
            vault.WriteFile(name, bytes);
            Expect(name, null, await Make(name, tile));
            var made = source.Made;
            Expect($"{name}, asked again", null, await Make(name, tile));
            Expect("not even read", made, source.Made);
        }
        vault.WriteFile("changed.jpg", Enc.Utf8("not yet"));
        Expect("a file that is no picture", null, await Make("changed.jpg", tile));
        vault.WriteFile("changed.jpg", Png(), IfExists.Replace);
        Expect("another one of that name is", false, await Make("changed.jpg", tile) is null);
        vault.WriteFile("43 MB.jpg", [.. Jpeg(300, 200, 1), .. new byte[43_000_000]]);
        var before = source.Made;
        Expect("a very large file", null, await Make("43 MB.jpg", tile));
        Expect("is not read for this", before, source.Made);

        // A damaged file in the vault, as opposed to a damaged picture.
        var victim = Directory.EnumerateFiles(app.VaultFolder, "*.obs", SearchOption.AllDirectories).MaxBy(File.GetCreationTimeUtc)!;
        var stored = File.ReadAllBytes(victim);
        stored[^20] ^= 1;
        File.WriteAllBytes(victim, stored);
        source.Close();

        // A handful of finished ones is kept, and those nobody wanted for longest go first. What a tile shows stays.
        var few = new Thumbnails(vault, maxKept: 3 * 64 * 64 * 4);
        var held = (await few.Make(RowFor(vault, "held 1.jpg"), tile, default))!;
        for (var i = 2; i <= 5; i++) few.Release((await few.Make(RowFor(vault, $"held {i}.jpg"), tile, default))!);
        Expect("within its budget", (3, 3L * 64 * 64 * 4), few.Kept);
        Expect("one that is on the screen is still whole", "red green blue white", CornersOf(held.Bitmap));
        few.Release(held);
        var read = few.Made;
        few.Release((await few.Make(RowFor(vault, "held 5.jpg"), tile, default))!);
        Expect("one that was kept is not made again", read, few.Made);
        few.Close();

        // The same through the window: signs where there is nothing to show, and no word of it.
        await app.Start();
        await app.Unlock();
        await app.Click("Photos");
        await app.Pictures();
        Expect("no picture, no error", true, app.Tiles.Count(tile => tile.HasSign) >= 4 && app.Notice == "");
        await app.Shot("43-signs");
    }

    private static async Task PicturesAndLock(Driver app)
    {
        var vault = app.Seed();
        for (var i = 0; i < 40; i++) vault.WriteFile($"{i:D2}.jpg", Jpeg(2400, 1600, 1));
        await app.Start();
        await app.Unlock();
        await app.Click("Photos");
        await app.Until(() => app.Tiles.Any(tile => tile.HasPicture), "the first picture");
        var source = app.Window.Thumbnails!;
        var shown = app.Tiles.Where(tile => tile.HasPicture).ToList();
        // In another size, so that all of them have to be made again.
        var asked = Enumerable.Range(0, 40).Select(i => source.Make(RowFor(vault, $"{i:D2}.jpg"), new PixelSize(700, 500), default)).ToList();
        int HandedOut() => asked.Count(making => making is { IsCompletedSuccessfully: true, Result: not null });
        await app.Until(() => HandedOut() > 0, "the first of them");
        var before = HandedOut();
        Expect("in the middle of it", true, before < 40);
        app.Window.LockWithComputer();
        Expect("none is kept", (0, 0L), source.Kept);
        Expect("none is on the screen", 0, app.Tiles.Count);
        Expect("nor in a tile that is gone", false, shown.Exists(tile => tile.HasPicture));
        await Task.WhenAll(asked);
        Expect("those that were being made are not handed out", before, HandedOut());
        Expect("and thrown away", (0, 0L), source.Kept);
        Expect("and none is to be had", null, await source.Make(RowFor(vault, "00.jpg"), new PixelSize(64, 64), default));
        Expect("a locked window has none", null, app.Window.Thumbnails);
        await app.Unlock();
        await app.Pictures();
        Expect("after unlocking there are new ones", false, app.Window.Thumbnails == source);

        // Someone looks at one of them when the vault is locked.
        await app.OpenPhoto("39.jpg");
        await app.Until(() => app.Viewed is not null, "the picture");
        app.Window.LockWithComputer();
        await app.Settle();
        Expect("closed with the vault", null, app.Viewed);
        ExpectText("locked", "The computer was locked", app.Notice);
    }

    private static async Task HiddenPhotos(Driver app)
    {
        var vault = app.Seed(("Lease.pdf", "1"));
        for (var i = 1; i <= 3; i++) vault.WriteFile($"Trip/secret {i}.jpg", Png());
        await app.Start();
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip");
        await app.SelectPhoto("secret 3.jpg");
        var tiles = app.Latest!.Split(" | ").Length;
        ExpectText("chosen", "Save a copy", string.Join('|', app.Buttons));
        await app.Click("Hide photos");
        await app.Until(() => app.Latest is not null, "the strip");
        Expect("as many tiles, and nothing on them", string.Join(" | ", Enumerable.Repeat("?", tiles)), app.Latest);
        Expect("no picture", 0, app.Tiles.Count);
        Expect("no name", false, app.Shows("secret"));
        Expect("nothing is chosen", false, app.Buttons.Contains("Save a copy"));
        await app.Shot("44-hidden");
        await app.Click("Photos");
        Expect("neither here", false, app.Shows("secret") || app.Tiles.Count > 0 || app.Rows.Contains("secret"));
        ExpectText("the months are no secret", DateTime.Now.Year.ToString(), app.Rows);
        await app.Shot("45-photos-hidden");
        await app.Press(Key.Enter);
        Expect("Enter opens nothing", null, app.Viewed);
        Expect("remembered", true, app.SavedSettings.HidePhotos);
        await app.Click("Files");
        await app.DoubleClick("Trip");
        Expect("ordinary lists are not touched", "secret 1.jpg | secret 2.jpg | secret 3.jpg", app.Rows);
        await app.Click("Photos");
        await app.Click("Show photos");
        await app.Pictures();
        Expect("shown again", true, app.Shows("secret 2.jpg"));
        Expect("and remembered", false, app.SavedSettings.HidePhotos);
    }

    private static async Task OnePicture(Driver app)
    {
        var vault = app.Seed(("broken.jpg", "no picture"), ("readme.txt", "x"));
        vault.WriteFile("a.jpg", Jpeg(1600, 800, 1));
        vault.WriteFile("b.jpg", Jpeg(1600, 800, 6));
        await app.Start();
        await app.Unlock();
        await app.DoubleClick("a.jpg");
        await app.Until(() => app.Viewed is not null, "the picture");
        Expect("the right way up", "red green blue white", CornersOf((Bitmap)app.Viewed!.Source!));
        await app.Shot("46-picture");
        await app.Press(Key.Right);
        await app.Until(() => app.Viewed is { Source: Bitmap { PixelSize: { Height: var height, Width: var width } } } && height > width, "the next one, standing");
        await app.Press(Key.Right);
        await app.Until(() => app.Shows("cannot be shown"), "why the third one cannot be shown");
        await app.Press(Key.Right);
        ExpectText("a text is not among them", "broken.jpg", app.Screen);
        await app.Click("Previous");
        var copy = Path.Combine(app.Home, "copy.jpg");
        app.Pickers.Saves.Enqueue(copy);
        await app.Click("Save a copy");
        ExpectText("saved from there", "1 file saved", app.Notice);
        Expect("the whole file", true, File.ReadAllBytes(copy).AsSpan().SequenceEqual(vault.ReadFile("b.jpg")));
        await app.DoubleClick("a.jpg");
        await app.Press(Key.Escape);
        Expect("Escape closes it", null, app.Viewed);
        await app.Press(Key.F2);
        Expect("and the list has the keyboard again", true, app.HasBox("Name"));
    }

    private static async Task ManyPhotos(Driver app)
    {
        var vault = app.Seed();
        var photo = Jpeg(1200, 900, 1);
        Parallel.For(0, 2000, i => vault.WriteFile($"Camera Roll/{2020 + i / 400}/{1 + i % 400 / 40:D2}/IMG_{i:D4}.jpg", photo));
        await app.Start();
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip");
        var frozen = await app.LongestFreeze(async () =>
        {
            await app.Click("Photos");
            await app.Pictures();
            for (var i = 0; i < 25; i++)
            {
                app.Wheel(-20);
                await Task.Delay(15);
            }
            await app.Pictures();
        });
        Expect("all of them", 2000, app.Rows.Split(" | ").Count(name => name.StartsWith("IMG_")));
        if (app.Tiles.Count > 80) throw new Failed($"{app.Tiles.Count} tiles exist, and one screen has room for a tenth of that");
        if (frozen > 700) throw new Failed($"the window was frozen for {frozen} ms");
        await app.Press(Key.End);
        await app.Pictures();
        ExpectText("the last one is reached with one key", "IMG_0000.jpg", string.Join(' ', app.Tiles.Select(tile => tile.File.Entry.Name)));
        await app.Shot("47-many-photos");
        await app.Press(Key.Up);
        await app.Press(Key.Enter);
        await app.Until(() => app.Viewed is not null, "a picture opened with the keyboard");
    }
}
