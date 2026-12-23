using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>A stream that reports what passes through it and stops when told to.</summary>
internal sealed class MeteredStream(Stream inner, Action<int> onBytes, CancellationToken cancel) : Stream
{
    public override int Read(Span<byte> buffer)
    {
        cancel.ThrowIfCancellationRequested();
        var read = inner.Read(buffer);
        onBytes(read);
        return read;
    }

    public override void Write(ReadOnlySpan<byte> buffer)
    {
        cancel.ThrowIfCancellationRequested();
        inner.Write(buffer);
        onBytes(buffer.Length);
    }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));
    public override void Write(byte[] buffer, int offset, int count) => Write(buffer.AsSpan(offset, count));
    public override bool CanRead => inner.CanRead;
    public override bool CanSeek => false;
    public override bool CanWrite => inner.CanWrite;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
    public override void Flush() => inner.Flush();
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
}

/// <summary>A file on disk and the path it gets in the vault.</summary>
internal sealed record IncomingFile(string Source, string Target, long Size);

/// <summary>What picking or dropping some files and folders comes down to.</summary>
internal sealed record Incoming(IReadOnlyList<IncomingFile> Files, IReadOnlyList<string> Folders, IReadOnlyList<Failure> Skipped)
{
    /// <summary>
    /// Look through <paramref name="paths"/> and lay their contents out under <paramref name="folder"/>, folders as
    /// they are. Everything is listed before anything is written, so that the total is known.
    /// </summary>
    public static Incoming Scan(IEnumerable<string> paths, string folder, string vaultRoot, CancellationToken cancel)
    {
        var files = new List<IncomingFile>();
        var folders = new List<string>();
        var skipped = new List<Failure>();
        var root = Path.TrimEndingDirectorySeparator(Path.GetFullPath(vaultRoot));
        var ignoreCase = OperatingSystem.IsLinux() ? StringComparison.Ordinal : StringComparison.OrdinalIgnoreCase;

        void Visit(FileSystemInfo item, string into)
        {
            cancel.ThrowIfCancellationRequested();
            var target = into.Length == 0 ? item.Name : $"{into}/{item.Name}";
            try
            {
                // A link can lead back to a folder above it, and then there is no end.
                if (item.LinkTarget is not null)
                {
                    skipped.Add(new Failure(item.FullName, "It is a link to another place."));
                }
                else if (item is FileInfo file)
                {
                    files.Add(new IncomingFile(file.FullName, target, file.Length));
                }
                else if (string.Equals(Path.TrimEndingDirectorySeparator(item.FullName), root, ignoreCase))
                {
                    skipped.Add(new Failure(item.FullName, "It is the folder this vault is kept in."));
                }
                else
                {
                    folders.Add(target);
                    foreach (var child in ((DirectoryInfo)item).EnumerateFileSystemInfos()) Visit(child, target);
                }
            }
            catch (Exception error) when (error is IOException or UnauthorizedAccessException)
            {
                skipped.Add(new Failure(item.FullName, Explain.Error(error)));
            }
        }

        foreach (var path in paths)
        {
            var full = Path.TrimEndingDirectorySeparator(Path.GetFullPath(path));
            Visit(Directory.Exists(full) ? new DirectoryInfo(full) : new FileInfo(full), folder);
        }
        return new Incoming(files, folders, skipped);
    }
}

/// <summary>Files on their way out of the vault.</summary>
internal static class Outgoing
{
    /// <summary>
    /// Write a file next to its final place and rename it when it is whole.
    ///
    /// A copy that fails halfway, because the disk is full or the file in the vault is damaged, must neither look like
    /// a good one nor have destroyed what was there before.
    /// </summary>
    public static void Write(string target, Action<Stream> write)
    {
        // Renaming over a read-only file fails, but only after everything was decrypted for it.
        if (File.Exists(target) && File.GetAttributes(target).HasFlag(FileAttributes.ReadOnly))
        {
            throw new UnauthorizedAccessException();
        }
        var partial = $"{target}.{Path.GetRandomFileName()}.part";
        try
        {
            using (var stream = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None)) write(stream);
            File.Move(partial, target, overwrite: true);
        }
        catch
        {
            File.Delete(partial);
            throw;
        }
    }

    public static bool IsInside(string path, string folder)
    {
        var way = Path.GetRelativePath(folder, Path.GetFullPath(path));
        // On another drive there is no way from one to the other, and it stays a full path.
        return !Path.IsPathRooted(way) && way.Split(Path.DirectorySeparatorChar)[0] != "..";
    }

    /// <summary>
    /// A name from the vault as this system can store it. Another device may have used characters that Windows does not
    /// allow, or one of the names it keeps for itself.
    /// </summary>
    public static string SafeName(string name)
    {
        var safe = string.Concat(name.Select(c => Array.IndexOf(Path.GetInvalidFileNameChars(), c) >= 0 ? '_' : c));
        if (!OperatingSystem.IsWindows()) return safe;
        safe = safe.TrimEnd('.', ' ');
        var stem = safe.Split('.')[0].TrimEnd().ToUpperInvariant();
        var reserved = stem is "CON" or "PRN" or "AUX" or "NUL"
            || (stem.Length == 4 && stem[..3] is "COM" or "LPT" && char.IsAsciiDigit(stem[3]));
        return safe.Length == 0 || reserved ? $"_{safe}" : safe;
    }
}
