using System.Text.RegularExpressions;

namespace Obscura.Core;

/// <summary>An object as a listing sees it, without opening it.</summary>
public sealed record StoredObject(string Path, long Size, DateTimeOffset? Modified = null);

/// <summary>
/// A storage target. Anything that can do these operations can back a vault.
///
/// Synchronous, like the Kotlin side and unlike the TypeScript one. That is a deliberate difference:
/// the desktop app calls this from a background task, and making the interface async would push
/// `await` through every layer of a library whose whole job is byte manipulation. Threading policy
/// belongs to the application.
/// </summary>
public interface IStorageBackend
{
    string Kind { get; }

    /// <summary>Store an object, replacing the one that has this name.</summary>
    void Put(string path, byte[] data);

    /// <summary>
    /// Store an object of a known length from a stream.
    ///
    /// The source is read to its end before the object becomes visible, and nothing is stored if that read
    /// throws or gives a different number of bytes. With <paramref name="replace"/> false an object that
    /// already has this name stays as it is, and the call fails with <see cref="AlreadyExistsException"/>.
    ///
    /// Optional: a backend that does not override this holds the object in memory once.
    /// </summary>
    void Put(string path, Stream source, long length, bool replace = true)
    {
        using var buffer = new MemoryStream();
        source.CopyTo(buffer);
        if (buffer.Length != length) throw new SourceChangedException();
        if (!replace && Stat(path) is not null) throw new AlreadyExistsException($"There is already an object at {path}.");
        Put(path, buffer.ToArray());
    }

    /// <summary>Read an object, or an inclusive byte range of one.</summary>
    byte[] Get(string path, (long Start, long End)? range = null);

    /// <summary>Read an object from its start, a piece at a time. Optional: the default holds it in memory.</summary>
    Stream Open(string path) => new MemoryStream(Get(path), writable: false);

    /// <summary>
    /// Every object whose path starts with <paramref name="prefix"/>, at any depth. An empty prefix is the
    /// whole store.
    /// </summary>
    IReadOnlyList<string> List(string prefix);

    /// <summary>The same with sizes. Optional: the default asks for each object in turn.</summary>
    IReadOnlyList<StoredObject> ListObjects(string prefix) =>
        List(prefix).Select(path => new StoredObject(path, Stat(path) ?? 0)).ToList();

    /// <summary>Delete an object. One that is not there is not an error; one that will not go is.</summary>
    void Delete(string path);

    /// <summary>Size in bytes, or null if the object does not exist. A check that fails throws.</summary>
    long? Stat(string path);

    /// <summary>
    /// Give an object another path. Never replaces: an occupied target fails with
    /// <see cref="AlreadyExistsException"/>.
    ///
    /// Optional: the default copies, verifies, then deletes. In any other order a failure in the middle
    /// loses the object.
    /// </summary>
    void Move(string from, string to)
    {
        if (Stat(to) is not null) throw new AlreadyExistsException($"There is already an object at {to}.");
        var data = Get(from);
        Put(to, data);
        if (Stat(to) != data.Length) throw new ObscuraException("The file could not be moved. It is still in its old place.");
        Delete(from);
    }
}

/// <summary>
/// The vault on the local filesystem.
///
/// This is the desktop's default and, for many people, its only storage: a folder they already back
/// up, sync with something they trust, or keep on an encrypted drive. It needs no account, no
/// network, and no permission from anyone.
/// </summary>
public sealed partial class FileSystemBackend : IStorageBackend
{
    /// <summary>Ending of a file that is still being written. Never listed, in any client.</summary>
    private const string TempSuffix = ".tmp";

    private const int CopyBuffer = 1 << 20;

    private readonly string _root;
    private readonly string _rootPrefix;
    private readonly Lock _publish = new();

    /// <param name="root">The vault folder.</param>
    /// <param name="create">
    /// Make the folder if it is missing. Off by default: a vault folder that has gone must be reported, and
    /// making an empty one in its place turns "where is my vault" into "you have no vault".
    /// </param>
    public FileSystemBackend(string root, bool create = false)
    {
        _root = Path.GetFullPath(root);
        // The root of a drive already ends in a separator. A second one made every path "escape" from E:\.
        _rootPrefix = Path.EndsInDirectorySeparator(_root) ? _root : _root + Path.DirectorySeparatorChar;
        if (create) Directory.CreateDirectory(_root);
        AssertRoot();
    }

    public string Kind => "filesystem";

    public string Root => _root;

    /// <summary>
    /// Every operation needs the folder to be there, and none of them may bring it back.
    ///
    /// The folder can be moved, renamed or unplugged while the app is open. Creating it again let new files
    /// land in a folder without a manifest, where nothing can open them, and report success.
    /// </summary>
    private void AssertRoot()
    {
        if (!Directory.Exists(_root)) throw new StorageGoneException(_root);
    }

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
        if (!full.StartsWith(_rootPrefix, StringComparison.Ordinal))
        {
            throw new ObscuraException($"object path escapes the vault root: {path}");
        }
        return full;
    }

    public void Put(string path, byte[] data)
    {
        using var source = new MemoryStream(data, writable: false);
        Put(path, source, data.Length);
    }

    public void Put(string path, Stream source, long length, bool replace = true)
    {
        var full = Resolve(path);
        AssertRoot();
        var folder = Path.GetDirectoryName(full)!;
        Directory.CreateDirectory(folder);

        // Write to a temporary file, flush it to the disk, then rename. A half-written object is
        // indistinguishable from a truncated one, and a truncated object in a vault is an unrecoverable
        // file rather than a retry. Without the flush a power cut can leave the new name on an empty file.
        // The name is random because two writers of one object would otherwise share the temporary file.
        var temp = Path.Combine(folder, $".tmp-{Enc.ToHex(ObscuraCrypto.RandomBytes(8))}{TempSuffix}");
        try
        {
            using (var file = Reserve(temp, length))
            {
                source.CopyTo(file, CopyBuffer);
                if (file.Position != length) throw new SourceChangedException();
                file.Flush(flushToDisk: true);
            }
            Publish(temp, full, replace);
        }
        catch
        {
            TryDelete(temp);
            throw;
        }
    }

    /// <summary>
    /// A new file with room for all of its content, to find out about a full disk now rather than twenty gigabytes
    /// later.
    /// </summary>
    private static FileStream Reserve(string file, long length)
    {
        // How .NET reports that there is no room: the first three on Windows, for a full disk, a file larger than the
        // disk allows and one larger than any disk, and on Linux with no code of its own.
        const int DiskFull = unchecked((int)0x80070070);
        const int FileTooLarge = unchecked((int)0x800700DF);
        const int InvalidParameter = unchecked((int)0x80070057);
        const int NoCode = unchecked((int)0x80131620);
        try
        {
            return new FileStream(file, new FileStreamOptions
            {
                Mode = FileMode.CreateNew,
                Access = FileAccess.Write,
                Share = FileShare.None,
                BufferSize = 0,
                PreallocationSize = length,
            });
        }
        catch (IOException error) when (error.HResult is DiskFull or FileTooLarge or InvalidParameter or NoCode)
        {
            throw new ObscuraException(
                $"There is no room for this on the vault's disk: it needs {Math.Max(1, length / 1_000_000)} MB. Free up space and try again." +
                (length > uint.MaxValue ? " A disk formatted as FAT32 cannot hold files over 4 GB." : ""));
        }
    }

    /// <summary>
    /// Give a finished file its real name.
    ///
    /// Sync tools and virus scanners open files for a moment right after they appear, and Windows refuses the
    /// rename while they do. A few short waits cover that; anything that lasts longer is reported. One rename at
    /// a time, because Windows also refuses one while another onto the same name is under way.
    /// </summary>
    private void Publish(string from, string to, bool replace)
    {
        lock (_publish)
        {
            for (var attempt = 1; ; attempt++)
            {
                try
                {
                    File.Move(from, to, overwrite: replace);
                    return;
                }
                catch (IOException) when (!replace && File.Exists(to))
                {
                    throw new AlreadyExistsException($"There is already an object at {Path.GetFileName(to)}.");
                }
                catch (Exception error) when (
                    error is IOException or UnauthorizedAccessException && attempt < 8 && OperatingSystem.IsWindows() && File.Exists(from))
                {
                    Thread.Sleep(40 * attempt);
                }
            }
        }
    }

    /// <summary>
    /// Delete what writes that never ended have left behind, such as most of a long video when the power went. Only
    /// files last written before <paramref name="beforeUtc"/>: the folder may be shared, and anything newer may be
    /// another program at work.
    /// </summary>
    public void RemoveUnfinished(DateTime beforeUtc)
    {
        AssertRoot();
        foreach (var file in Directory.EnumerateFiles(_root, $".tmp-*{TempSuffix}", SearchOption.AllDirectories))
        {
            // Our own names and nobody else's. Sync tools have theirs in the same folder.
            if (Unfinished().IsMatch(Path.GetFileName(file)) && File.GetLastWriteTimeUtc(file) < beforeUtc) TryDelete(file);
        }
    }

    [GeneratedRegex(@"^\.tmp-[0-9a-f]{16}\.tmp$")]
    private static partial Regex Unfinished();

    private static void TryDelete(string file)
    {
        try
        {
            File.Delete(file);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // The caller is already reporting why the write failed. A leftover temporary file is never listed.
        }
    }

    public Stream Open(string path)
    {
        var full = Resolve(path);
        try
        {
            // Shared with everything: a sync tool may hold the file open, and what comes out is verified anyway.
            return new FileStream(full, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 0);
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            AssertRoot();
            throw new NotFoundException($"no such object: {path}");
        }
    }

    public byte[] Get(string path, (long Start, long End)? range = null)
    {
        using var stream = Open(path);
        var (start, end) = range ?? (0, stream.Length - 1);
        // Inclusive end, matching HTTP Range semantics and the other two implementations.
        var length = Math.Min(end - start + 1, Math.Max(0, stream.Length - start));
        if (length <= 0) return [];
        if (length > Array.MaxLength) throw new ObscuraException("This file is too large to read in one piece.");
        stream.Seek(start, SeekOrigin.Begin);
        var buffer = new byte[length];
        stream.ReadExactly(buffer);
        return buffer;
    }

    public IReadOnlyList<string> List(string prefix) => ListObjects(prefix).Select(entry => entry.Path).ToList();

    public IReadOnlyList<StoredObject> ListObjects(string prefix)
    {
        // Only the folder the prefix points into is read. Walking the whole vault for every folder froze the
        // window for seconds once it held some thousands of files.
        var slash = prefix.LastIndexOf('/');
        var folder = new DirectoryInfo(slash < 0 ? _root : Resolve(prefix[..slash]));
        var results = new List<StoredObject>();
        try
        {
            foreach (var file in slash < 0 ? WalkRoot(folder) : folder.EnumerateFiles("*", Everything))
            {
                if (file.Name.EndsWith(TempSuffix, StringComparison.Ordinal)) continue;
                var relative = Path.GetRelativePath(_root, file.FullName).Replace(Path.DirectorySeparatorChar, '/');
                if (relative.StartsWith(prefix, StringComparison.Ordinal))
                {
                    results.Add(new StoredObject(relative, file.Length, new DateTimeOffset(file.LastWriteTimeUtc, TimeSpan.Zero)));
                }
            }
        }
        catch (DirectoryNotFoundException)
        {
            // No such folder in the store is an ordinary answer. No store at all is not.
            AssertRoot();
            return [];
        }
        results.Sort((a, b) => string.CompareOrdinal(a.Path, b.Path));
        return results;
    }

    /// <summary>Hidden files included, and a folder that cannot be read is an error rather than a gap.</summary>
    private static readonly EnumerationOptions Everything = new()
    {
        RecurseSubdirectories = true,
        IgnoreInaccessible = false,
        AttributesToSkip = FileAttributes.None,
    };

    /// <summary>
    /// The whole store. The root of a drive also holds folders that belong to the system and refuse to be
    /// read, so at this level, and only for folders that are not the vault's own, those are left out.
    /// </summary>
    private static IEnumerable<FileInfo> WalkRoot(DirectoryInfo root)
    {
        foreach (var file in root.EnumerateFiles()) yield return file;
        foreach (var folder in root.EnumerateDirectories())
        {
            FileInfo[] files;
            try
            {
                files = folder.GetFiles("*", Everything);
            }
            catch (UnauthorizedAccessException) when (folder.Name != "d")
            {
                continue;
            }
            foreach (var file in files) yield return file;
        }
    }

    public void Delete(string path)
    {
        var full = Resolve(path);
        AssertRoot();
        try
        {
            File.Delete(full);
        }
        catch (DirectoryNotFoundException)
        {
            // Already gone, along with its folder.
        }
    }

    public long? Stat(string path)
    {
        // Not File.Exists: that answers "no" when it was refused or the drive did not respond, and "there is
        // no vault here" is the one wrong answer that ends with a new vault over an old one.
        try
        {
            return new FileInfo(Resolve(path)).Length;
        }
        catch (Exception error) when (error is FileNotFoundException or DirectoryNotFoundException)
        {
            AssertRoot();
            return null;
        }
    }

    public void Move(string from, string to)
    {
        var source = Resolve(from);
        var target = Resolve(to);
        AssertRoot();
        if (!File.Exists(source)) throw new NotFoundException($"no such object: {from}");
        Directory.CreateDirectory(Path.GetDirectoryName(target)!);
        Publish(source, target, replace: false);
    }
}

/// <summary>In-memory storage. Used by the vector runner and by anyone trying the app out.</summary>
public sealed class MemoryBackend : IStorageBackend
{
    private readonly SortedDictionary<string, byte[]> _objects = new(StringComparer.Ordinal);

    public string Kind => "memory";

    public void Put(string path, byte[] data)
    {
        lock (_objects) _objects[path] = (byte[])data.Clone();
    }

    public byte[] Get(string path, (long Start, long End)? range = null)
    {
        byte[]? data;
        lock (_objects)
        {
            if (!_objects.TryGetValue(path, out data)) throw new NotFoundException($"no such object: {path}");
        }
        if (range is null) return (byte[])data.Clone();
        var (start, end) = range.Value;
        var length = (int)Math.Min(end - start + 1, Math.Max(0, data.Length - start));
        return length <= 0 ? [] : data.AsSpan((int)start, length).ToArray();
    }

    public IReadOnlyList<string> List(string prefix)
    {
        lock (_objects) return _objects.Keys.Where(k => k.StartsWith(prefix, StringComparison.Ordinal)).ToList();
    }

    public void Delete(string path)
    {
        lock (_objects) _objects.Remove(path);
    }

    public long? Stat(string path)
    {
        lock (_objects) return _objects.TryGetValue(path, out var data) ? data.Length : null;
    }
}
