using System.Security.Cryptography;
using Avalonia;
using Avalonia.Media.Imaging;
using Avalonia.Platform;
using Obscura.Core;
using Row = Obscura.Desktop.MainWindow.Row;

namespace Obscura.Desktop;

/// <summary>
/// Small pictures of the photos in a vault.
///
/// Made here from the decrypted file and kept in memory only, for as long as the vault is open. Two at a time, in the
/// order in which they were asked for, and what nobody wants any more before its turn is never begun. Where there is
/// nothing to show, for whatever reason, the answer is null and stays that way: it is no error, and trying again would
/// only cost time.
/// </summary>
/// <param name="vault">The open vault.</param>
/// <param name="maxKept">How many bytes of finished pictures are kept. The ones not wanted for longest go first.</param>
internal sealed class Thumbnails(Vault vault, long maxKept = 64L * 1024 * 1024)
{
    /// <summary>Files above this are not read for the sake of a small picture.</summary>
    internal const long MaxBytes = 40L * 1024 * 1024;

    /// <summary>More pixels than this are not decoded, neither in one picture nor in two at the same time: four bytes for each.</summary>
    internal const long MaxPixels = 100_000_000;

    /// <summary>A finished picture. Whoever shows it gives it back with <see cref="Release"/>.</summary>
    internal sealed class Picture(Bitmap bitmap)
    {
        public Bitmap Bitmap => bitmap;
        internal long Bytes { get; } = 4L * bitmap.PixelSize.Width * bitmap.PixelSize.Height;
        internal int Users;
        internal bool IsKept;
    }

    private sealed record Key(string Path, long? Size, DateTimeOffset? Modified, PixelSize Tile);

    private readonly object _gate = new();
    private readonly Dictionary<Key, LinkedListNode<(Key Key, Picture Picture)>> _kept = [];

    /// <summary>The one that was not wanted for longest comes first.</summary>
    private readonly LinkedList<(Key Key, Picture Picture)> _order = [];

    /// <summary>Files that do not get one.</summary>
    private readonly HashSet<(string, long?, DateTimeOffset?)> _without = [];

    private readonly SemaphoreSlim _turns = new(2);
    private readonly CancellationTokenSource _closing = new();
    private long _bytes;
    private long _decoding;

    /// <summary>How much is kept at the moment.</summary>
    internal (int Pictures, long Bytes) Kept
    {
        get
        {
            lock (_gate) return (_order.Count, _bytes);
        }
    }

    /// <summary>How many were read from the vault so far.</summary>
    internal int Made => _made;

    private int _made;

    /// <summary>
    /// The picture of a file, cut to the shape of <paramref name="tile"/> around its middle. Null when there is none to
    /// be had, when nobody wants it any more, and when the vault is locked.
    /// </summary>
    public async Task<Picture?> Make(Row file, PixelSize tile, CancellationToken stop)
    {
        var key = new Key(file.Path, file.Entry.Size, file.Entry.Modified, tile);
        if (Known(key, out var known)) return known;
        using var either = CancellationTokenSource.CreateLinkedTokenSource(stop, _closing.Token);
        try
        {
            await _turns.WaitAsync(either.Token);
        }
        catch (OperationCanceledException)
        {
            return null;
        }
        try
        {
            // Another tile may have asked for the same one a moment earlier.
            if (Known(key, out known)) return known;
            var bitmap = await Task.Run(() => Draw(file, tile, whole: false, either.Token));
            return Keep(key, bitmap);
        }
        catch (Exception error)
        {
            // Damaged, too large, or something that cannot be decoded here. A tile without a picture says as much. What
            // ends everything, such as a folder that has gone, is said by whoever uses the vault next.
            if (error is not (OperationCanceledException or VaultLockedException or StorageGoneException or ManifestMissingException))
            {
                lock (_gate) _without.Add((key.Path, key.Size, key.Modified));
            }
            return null;
        }
        finally
        {
            _turns.Release();
        }
    }

    /// <summary>
    /// The whole picture, no larger than <paramref name="space"/>. For someone who looks at this one, so it is not kept
    /// and whoever gets it disposes of it. Says why when it cannot be shown.
    /// </summary>
    public Bitmap Show(Row file, PixelSize space, CancellationToken stop)
    {
        using var either = CancellationTokenSource.CreateLinkedTokenSource(stop, _closing.Token);
        try
        {
            return Draw(file, space, whole: true, either.Token);
        }
        catch (Exception error) when (error is not (OperationCanceledException or ObscuraException or IOException))
        {
            throw new ObscuraException("This picture cannot be shown. Save a copy to open it in another program.");
        }
    }

    private bool Known(Key key, out Picture? picture)
    {
        lock (_gate)
        {
            picture = null;
            if (_closing.IsCancellationRequested || _without.Contains((key.Path, key.Size, key.Modified)) || key.Size > MaxBytes) return true;
            if (!_kept.TryGetValue(key, out var node)) return false;
            _order.Remove(node);
            _order.AddLast(node);
            picture = node.Value.Picture;
            picture.Users++;
            return true;
        }
    }

    private Picture? Keep(Key key, Bitmap bitmap)
    {
        lock (_gate)
        {
            if (_closing.IsCancellationRequested)
            {
                bitmap.Dispose();
                return null;
            }
            var picture = new Picture(bitmap) { Users = 1, IsKept = true };
            _kept[key] = _order.AddLast((key, picture));
            _bytes += picture.Bytes;
            while (_bytes > maxKept && _order.First is { } oldest)
            {
                _order.RemoveFirst();
                _kept.Remove(oldest.Value.Key);
                _bytes -= oldest.Value.Picture.Bytes;
                oldest.Value.Picture.IsKept = false;
                if (oldest.Value.Picture.Users == 0) oldest.Value.Picture.Bitmap.Dispose();
            }
            return picture;
        }
    }

    /// <summary>The tile that had it is gone.</summary>
    public void Release(Picture picture)
    {
        lock (_gate)
        {
            if (--picture.Users == 0 && !picture.IsKept) picture.Bitmap.Dispose();
        }
    }

    /// <summary>
    /// Drop everything. What is being made at the moment is thrown away as soon as it is done. Take the tiles off the
    /// screen first: what they show is gone after this.
    /// </summary>
    public void Close()
    {
        lock (_gate)
        {
            _closing.Cancel();
            foreach (var (_, picture) in _order) picture.Bitmap.Dispose();
            _order.Clear();
            _kept.Clear();
            _without.Clear();
            _bytes = 0;
        }
    }

    // ── making one ───────────────────────────────────────────────────────────

    /// <summary>Takes a decrypted picture as it comes, and ends it as soon as its first bytes say that it is of no use.</summary>
    private sealed class Incoming(long size, bool whole, CancellationToken stop) : Stream
    {
        private byte[] _bytes = new byte[Math.Clamp(size, 1024, MaxBytes)];
        private int _length;
        public PictureHead? Head { get; private set; }

        public MemoryStream Read() => new(_bytes, 0, _length, writable: false);

        public override void Write(ReadOnlySpan<byte> piece)
        {
            stop.ThrowIfCancellationRequested();
            if (_length + piece.Length > MaxBytes) throw TooLarge(whole);
            if (_length + piece.Length > _bytes.Length)
            {
                var larger = new byte[Math.Min(MaxBytes, 2L * (_length + piece.Length))];
                _bytes.AsSpan(0, _length).CopyTo(larger);
                Clear();
                _bytes = larger;
            }
            piece.CopyTo(_bytes.AsSpan(_length));
            _length += piece.Length;
            if (Head is not null) return;
            Head = PictureHead.Read(_bytes.AsSpan(0, _length), out var more);
            if (Head is null && !more) throw new InvalidDataException("no picture");
            if (Head?.Pixels > MaxPixels) throw TooLarge(whole);
        }

        /// <summary>What is in here was never meant to be readable for longer than it takes.</summary>
        public void Clear() => CryptographicOperations.ZeroMemory(_bytes);

        public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));
        public override bool CanRead => false;
        public override bool CanSeek => false;
        public override bool CanWrite => true;
        public override long Length => _length;
        public override long Position { get => _length; set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
    }

    private static ObscuraException TooLarge(bool whole) =>
        new(whole ? "This picture is too large to show here. Save a copy to open it in another program." : "too large");

    private WriteableBitmap Draw(Row file, PixelSize space, bool whole, CancellationToken stop)
    {
        if (file.Entry.Size > MaxBytes) throw TooLarge(whole);
        var incoming = new Incoming(file.Entry.Size ?? 1024 * 1024, whole, stop);
        try
        {
            Interlocked.Increment(ref _made);
            vault.ReadTo(file.Path, incoming);
            if (incoming.Head is not { } head) throw new InvalidDataException("no picture");
            TakeRoom(head.Pixels, stop);
            try
            {
                using var stream = incoming.Read();
                return Shrink(stream, head, space, whole);
            }
            finally
            {
                Interlocked.Add(ref _decoding, -head.Pixels);
            }
        }
        finally
        {
            incoming.Clear();
        }
    }

    /// <summary>Two at a time are fine as long as both are small. A large one waits until it has the room for itself.</summary>
    private void TakeRoom(long pixels, CancellationToken stop)
    {
        while (true)
        {
            stop.ThrowIfCancellationRequested();
            var busy = Interlocked.Read(ref _decoding);
            if (busy > 0 && busy + pixels > MaxPixels) stop.WaitHandle.WaitOne(20);
            else if (Interlocked.CompareExchange(ref _decoding, busy + pixels, busy) == busy) return;
        }
    }

    /// <summary>
    /// Decode straight to the size it is wanted in, never larger than it is, then turn it the way the camera says and cut
    /// it to the shape of its place.
    /// </summary>
    private static WriteableBitmap Shrink(Stream stream, PictureHead head, PixelSize space, bool whole)
    {
        var (width, height) = head.OnItsSide ? (head.Height, head.Width) : (head.Width, head.Height);
        var (across, down) = ((double)space.Width / width, (double)space.Height / height);
        var scale = Math.Min(1, whole ? Math.Min(across, down) : Math.Max(across, down));
        using var source = WriteableBitmap.DecodeToWidth(stream, Math.Max(1, (int)Math.Ceiling(head.Width * scale)), BitmapInterpolationMode.MediumQuality);

        var stored = source.PixelSize;
        var shown = head.OnItsSide ? new PixelSize(stored.Height, stored.Width) : stored;
        var cut = whole ? shown : new PixelSize(Math.Min(shown.Width, space.Width), Math.Min(shown.Height, space.Height));
        var (left, top) = ((shown.Width - cut.Width) / 2, (shown.Height - cut.Height) / 2);

        var from = Pixels(source);
        var to = new int[cut.Width * cut.Height];
        var (right, bottom) = (stored.Width - 1, stored.Height - 1);
        for (var y = 0; y < cut.Height; y++)
        {
            for (var x = 0; x < cut.Width; x++)
            {
                var (sx, sy) = (x + left, y + top);
                // Where the pixel that belongs here lies in the picture as it was stored.
                var (fx, fy) = head.Orientation switch
                {
                    2 => (right - sx, sy),
                    3 => (right - sx, bottom - sy),
                    4 => (sx, bottom - sy),
                    5 => (sy, sx),
                    6 => (sy, bottom - sx),
                    7 => (right - sy, bottom - sx),
                    8 => (right - sy, sx),
                    _ => (sx, sy),
                };
                to[y * cut.Width + x] = from[fy * stored.Width + fx];
            }
        }
        var result = new WriteableBitmap(cut, new Vector(96, 96), source.Format, source.AlphaFormat);
        using (var place = result.Lock())
        {
            for (var y = 0; y < cut.Height; y++)
            {
                System.Runtime.InteropServices.Marshal.Copy(to, y * cut.Width, place.Address + y * place.RowBytes, cut.Width);
            }
        }
        return result;
    }

    private static int[] Pixels(WriteableBitmap bitmap)
    {
        var size = bitmap.PixelSize;
        var pixels = new int[size.Width * size.Height];
        using var place = bitmap.Lock();
        if (place.Format.BitsPerPixel != 32) throw new InvalidDataException("not four bytes for a pixel");
        for (var y = 0; y < size.Height; y++)
        {
            System.Runtime.InteropServices.Marshal.Copy(place.Address + y * place.RowBytes, pixels, y * size.Width, size.Width);
        }
        return pixels;
    }
}
