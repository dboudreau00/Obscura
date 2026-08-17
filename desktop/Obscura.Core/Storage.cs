namespace Obscura.Core;

/// <summary>
/// A storage target. Anything that can do these five operations can back a vault.
///
/// Synchronous, like the Kotlin side and unlike the TypeScript one. That is a deliberate difference:
/// the desktop app calls this from a background task, and making the interface async would push
/// `await` through every layer of a library whose whole job is byte manipulation. Threading policy
/// belongs to the application.
/// </summary>
public interface IStorageBackend
{
    string Kind { get; }

    void Put(string path, byte[] data);

    /// <summary>Read an object, or an inclusive byte range of one.</summary>
    byte[] Get(string path, (long Start, long End)? range = null);

    IReadOnlyList<string> List(string prefix);

    void Delete(string path);

    /// <summary>Size in bytes, or null if the object does not exist.</summary>
    long? Stat(string path);
}

public sealed class NotFoundException(string message) : ObscuraException(message);

/// <summary>
/// The vault on the local filesystem.
///
/// This is the desktop's default and, for many people, its only storage: a folder they already back
/// up, sync with something they trust, or keep on an encrypted drive. It needs no account, no
/// network, and no permission from anyone.
/// </summary>
public sealed class FileSystemBackend : IStorageBackend
{
    private readonly string _root;

    public FileSystemBackend(string root)
    {
        _root = Path.GetFullPath(root);
        Directory.CreateDirectory(_root);
    }

    public string Kind => "filesystem";

    public string Root => _root;

    /// <summary>
    /// Map a vault object path to a real one, refusing anything that escapes the root.
    ///
    /// Object paths are derived from HMACs and base64url, so they cannot contain traversal segments
    /// in normal operation. This exists for the abnormal case: a corrupted or hostile listing must
    /// not be able to talk this backend into writing outside the folder the user chose.
    /// </summary>
    private string Resolve(string path)
    {
        if (path.Length == 0) throw new ObscuraException("object path must not be empty");
        var full = Path.GetFullPath(Path.Combine(_root, path.Replace('/', Path.DirectorySeparatorChar)));
        if (!full.StartsWith(_root + Path.DirectorySeparatorChar, StringComparison.Ordinal) && full != _root)
        {
            throw new ObscuraException($"object path escapes the vault root: {path}");
        }
        return full;
    }

    public void Put(string path, byte[] data)
    {
        var full = Resolve(path);
        Directory.CreateDirectory(Path.GetDirectoryName(full)!);

        // Write to a temporary file and rename. A half-written object is indistinguishable from a
        // truncated one, and a truncated object in a vault is an unrecoverable file rather than a
        // retry — the rename is what makes an interrupted write leave the previous bytes intact.
        var temp = full + ".tmp";
        File.WriteAllBytes(temp, data);
        File.Move(temp, full, overwrite: true);
    }

    public byte[] Get(string path, (long Start, long End)? range = null)
    {
        var full = Resolve(path);
        if (!File.Exists(full)) throw new NotFoundException($"no such object: {path}");

        if (range is null) return File.ReadAllBytes(full);

        var (start, end) = range.Value;
        using var stream = File.OpenRead(full);
        // Inclusive end, matching HTTP Range semantics and the other two implementations.
        var length = (int)Math.Min(end - start + 1, Math.Max(0, stream.Length - start));
        if (length <= 0) return [];
        stream.Seek(start, SeekOrigin.Begin);
        var buffer = new byte[length];
        stream.ReadExactly(buffer);
        return buffer;
    }

    public IReadOnlyList<string> List(string prefix)
    {
        var results = new List<string>();
        if (!Directory.Exists(_root)) return results;

        foreach (var file in Directory.EnumerateFiles(_root, "*", SearchOption.AllDirectories))
        {
            if (file.EndsWith(".tmp", StringComparison.Ordinal)) continue;
            var relative = Path.GetRelativePath(_root, file).Replace(Path.DirectorySeparatorChar, '/');
            if (relative.StartsWith(prefix, StringComparison.Ordinal)) results.Add(relative);
        }
        results.Sort(StringComparer.Ordinal);
        return results;
    }

    public void Delete(string path)
    {
        var full = Resolve(path);
        if (File.Exists(full)) File.Delete(full);
    }

    public long? Stat(string path)
    {
        var full = Resolve(path);
        return File.Exists(full) ? new FileInfo(full).Length : null;
    }

    /// <summary>Total bytes stored, for the settings screen.</summary>
    public long UsedBytes() =>
        Directory.Exists(_root)
            ? Directory.EnumerateFiles(_root, "*", SearchOption.AllDirectories).Sum(f => new FileInfo(f).Length)
            : 0;
}

/// <summary>In-memory storage. Used by the vector runner and by anyone trying the app out.</summary>
public sealed class MemoryBackend : IStorageBackend
{
    private readonly SortedDictionary<string, byte[]> _objects = new(StringComparer.Ordinal);

    public string Kind => "memory";

    public void Put(string path, byte[] data) => _objects[path] = (byte[])data.Clone();

    public byte[] Get(string path, (long Start, long End)? range = null)
    {
        if (!_objects.TryGetValue(path, out var data)) throw new NotFoundException($"no such object: {path}");
        if (range is null) return (byte[])data.Clone();
        var (start, end) = range.Value;
        var length = (int)Math.Min(end - start + 1, Math.Max(0, data.Length - start));
        return length <= 0 ? [] : data.AsSpan((int)start, length).ToArray();
    }

    public IReadOnlyList<string> List(string prefix) =>
        _objects.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToList();

    public void Delete(string path) => _objects.Remove(path);

    public long? Stat(string path) => _objects.TryGetValue(path, out var data) ? data.Length : null;
}
