using System.Text.RegularExpressions;
using Obscura.Core;
using Row = Obscura.Desktop.MainWindow.Row;

namespace Obscura.Desktop;

/// <summary>What a file is by its name. Its content says more, but reading it for every line of a list costs too much.</summary>
internal enum Medium { None, Photo, Video }

/// <summary>
/// The whole vault by name, for whatever has to look at all of it: the latest photos, the pages of photos and documents,
/// and how many files are in a folder.
///
/// It shows one moment. After a change it is read again, behind what is on the screen, and nobody waits for that.
/// </summary>
internal sealed partial class VaultIndex
{
    /// <summary>The photos and videos of one month, newest first. <paramref name="First"/> is its first day, or null when no date is known.</summary>
    internal sealed record Month(DateOnly? First, IReadOnlyList<Row> Items);

    /// <summary>Every photo, by the time it was stored, which is the only one a vault keeps. Newest first.</summary>
    public IReadOnlyList<Row> Photos { get; }

    /// <summary>Photos and videos by month, the newest month first.</summary>
    public IReadOnlyList<Month> Months { get; }

    /// <summary>Everything that is neither photo nor video, newest first.</summary>
    public IReadOnlyList<Row> Documents { get; }

    private readonly Dictionary<string, int> _counts;

    /// <summary>How many files are in a folder, with everything further down.</summary>
    public int CountIn(string folder) => _counts.GetValueOrDefault(folder);

    private VaultIndex(List<Row> files, Dictionary<string, int> counts)
    {
        files.Sort((a, b) =>
        {
            var byTime = Nullable.Compare(b.Entry.Modified, a.Entry.Modified);
            return byTime != 0 ? byTime : string.CompareOrdinal(b.Path, a.Path);
        });
        Photos = files.FindAll(file => MediumOf(file.Path) == Medium.Photo);
        Documents = files.FindAll(file => MediumOf(file.Path) == Medium.None);
        Months = files.Where(file => MediumOf(file.Path) != Medium.None)
            .GroupBy(MonthOf)
            .OrderByDescending(month => month.Key ?? DateOnly.MinValue)
            .Select(month => new Month(month.Key, month.ToList()))
            .ToList();
        _counts = counts;
    }

    public static VaultIndex Read(Vault vault, CancellationToken stop)
    {
        var files = new List<Row>();
        var counts = new Dictionary<string, int>();
        int Walk(string folder)
        {
            stop.ThrowIfCancellationRequested();
            IReadOnlyList<Vault.Entry> entries;
            try
            {
                entries = vault.ListDetailed(folder).Entries;
            }
            catch (Exception error) when (folder.Length > 0 && error is IntegrityException or NotFoundException)
            {
                // Damaged, or deleted on another device a moment ago. That does not take the photos of the other folders
                // away, and opening this one says what is wrong with it.
                return 0;
            }
            var count = 0;
            foreach (var entry in entries)
            {
                if (folder.Length == 0 && entry.Name == Vault.InternalFolder) continue;
                var path = folder.Length == 0 ? entry.Name : $"{folder}/{entry.Name}";
                if (entry.IsDirectory)
                {
                    count += Walk(path);
                    continue;
                }
                files.Add(new Row(entry, path));
                count++;
            }
            counts[folder] = count;
            return count;
        }
        Walk("");
        return new VaultIndex(files, counts);
    }

    private static readonly HashSet<string> PhotoTypes = new(StringComparer.OrdinalIgnoreCase)
        { "jpg", "jpeg", "png", "gif", "webp", "avif", "bmp", "heic", "heif" };

    private static readonly HashSet<string> VideoTypes = new(StringComparer.OrdinalIgnoreCase)
        { "mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp", "3g2", "mts", "m2ts", "mpg", "mpeg", "wmv", "flv", "ogv" };

    public static Medium MediumOf(string path)
    {
        var type = path[(path.LastIndexOf('.') + 1)..];
        return PhotoTypes.Contains(type) ? Medium.Photo : VideoTypes.Contains(type) ? Medium.Video : Medium.None;
    }

    /// <summary>
    /// The month a photo belongs to.
    ///
    /// The phone's backup and an import put photos into a folder for the year and one for the month in which they were
    /// taken, and that is what someone looks for. A library of ten years that came in today would otherwise be one month.
    /// </summary>
    private static DateOnly? MonthOf(Row file)
    {
        if (YearAndMonth().Match(file.Folder) is { Success: true } match)
        {
            return new DateOnly(int.Parse(match.Groups[1].ValueSpan), int.Parse(match.Groups[2].ValueSpan), 1);
        }
        return file.Entry.Modified is { LocalDateTime: var stored } ? new DateOnly(stored.Year, stored.Month, 1) : null;
    }

    [GeneratedRegex(@"(?:^|/)((?:19|20)\d\d)/(0[1-9]|1[0-2])$")]
    private static partial Regex YearAndMonth();
}
