using Obscura.Core;

namespace Obscura.Vectors;

/// <summary>
/// A backend that lets a test step in before each operation: to fail it, to lock the vault, or to let
/// "another device" act at exactly the wrong moment. Races that need two machines happen here on one thread.
/// </summary>
internal sealed class HookedBackend(IStorageBackend inner) : IStorageBackend
{
    /// <summary>Called with the operation ("put", "get", "list", "delete", "stat", "move") and the path.</summary>
    public Action<string, string>? Before { get; set; }

    public IStorageBackend Inner => inner;
    public string Kind => inner.Kind;

    private bool _inHook;

    private T Do<T>(string operation, string path, Func<T> act)
    {
        // What the hook does itself is not hooked.
        if (_inHook || Before is not { } hook) return act();
        _inHook = true;
        try
        {
            hook(operation, path);
        }
        finally
        {
            _inHook = false;
        }
        return act();
    }

    private void Do(string operation, string path, Action act) => Do(operation, path, () => { act(); return 0; });

    public void Put(string path, byte[] data) => Do("put", path, () => inner.Put(path, data));

    public void Put(string path, Stream source, long length, bool replace = true) =>
        Do("put", path, () => inner.Put(path, source, length, replace));

    public byte[] Get(string path, (long Start, long End)? range = null) => Do("get", path, () => inner.Get(path, range));
    public Stream Open(string path) => Do("get", path, () => inner.Open(path));
    public IReadOnlyList<string> List(string prefix) => Do("list", prefix, () => inner.List(prefix));
    public IReadOnlyList<StoredObject> ListObjects(string prefix) => Do("list", prefix, () => inner.ListObjects(prefix));
    public void Delete(string path) => Do("delete", path, () => inner.Delete(path));
    public long? Stat(string path) => Do("stat", path, () => inner.Stat(path));
    public void Move(string from, string to) => Do("move", from, () => inner.Move(from, to));
}

/// <summary>
/// A store across a network: every call takes a moment, never the same one, and "only if it is not there" is a
/// question followed by a write, not one step.
/// </summary>
internal sealed class SlowBackend : IStorageBackend
{
    private readonly MemoryBackend _inner = new();

    private T Later<T>(Func<T> act)
    {
        Thread.Sleep(Random.Shared.Next(6));
        return act();
    }

    public string Kind => "slow";
    public void Put(string path, byte[] data) => Later(() => { _inner.Put(path, data); return 0; });
    public byte[] Get(string path, (long Start, long End)? range = null) => Later(() => _inner.Get(path, range));
    public IReadOnlyList<string> List(string prefix) => Later(() => _inner.List(prefix));
    public void Delete(string path) => Later(() => { _inner.Delete(path); return 0; });
    public long? Stat(string path) => Later(() => _inner.Stat(path));
}

/// <summary>A source of any size that costs no memory, with a callback on every read.</summary>
internal sealed class PatternStream(long length, Action<long>? onRead = null) : Stream
{
    private long _at;

    public static byte At(long index) => (byte)(index * 31 + 7);

    public override int Read(byte[] buffer, int offset, int count)
    {
        onRead?.Invoke(_at);
        var take = (int)Math.Min(count, length - _at);
        for (var i = 0; i < take; i++) buffer[offset + i] = At(_at + i);
        _at += take;
        return take;
    }

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => length;
    public override long Position { get => _at; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

/// <summary>Checks that what arrives is <see cref="PatternStream"/>'s content, without keeping it.</summary>
internal sealed class PatternSink(Action<long>? onWrite = null) : Stream
{
    public long Written { get; private set; }
    public bool Matches { get; private set; } = true;

    public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        onWrite?.Invoke(Written);
        for (var i = 0; i < buffer.Length; i++) Matches &= buffer[i] == PatternStream.At(Written + i);
        Written += buffer.Length;
    }

    public override bool CanRead => false;
    public override bool CanSeek => false;
    public override bool CanWrite => true;
    public override long Length => Written;
    public override long Position { get => Written; set => throw new NotSupportedException(); }
    public override void Flush() { }
    public override int Read(byte[] buffer, int offset, int count) => throw new NotSupportedException();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
}

/// <summary>A folder of its own for one test, removed afterwards.</summary>
internal sealed class ScratchFolder : IDisposable
{
    public string Path { get; } = System.IO.Path.Combine(System.IO.Path.GetTempPath(), $"obscura-test-{Guid.NewGuid():N}");

    public ScratchFolder() => Directory.CreateDirectory(Path);

    public IEnumerable<string> Files(string pattern = "*") =>
        Directory.Exists(Path) ? Directory.EnumerateFiles(Path, pattern, SearchOption.AllDirectories) : [];

    public void Dispose()
    {
        if (Directory.Exists(Path)) Directory.Delete(Path, recursive: true);
    }
}
