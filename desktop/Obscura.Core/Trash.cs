using System.Globalization;
using System.Text.Json.Nodes;

namespace Obscura.Core;

/// <summary>A file in the trash. Path and date are null when nothing recorded where it came from.</summary>
public sealed record TrashItem(string Id, string? OriginalPath, long Size, DateTimeOffset? DeletedAt);

/// <summary>Something that could not be done, and why. The rest went on.</summary>
public sealed record Failure(string Path, string Reason);

/// <summary>
/// Trash: a delete you can take back (spec section 7.6).
///
/// In a vault that nobody else can read, a mistaken delete has no support ticket behind it. So deleting moves
/// the file to <c>.obscura/trash/&lt;id&gt;</c> and records where it was in <c>&lt;id&gt;.json</c> next to it.
/// Nothing in here expires on a timer the user did not set.
///
/// One record per item. Versions before 0.6 kept a single shared <c>index.json</c>, and two deletes at once
/// lost entries from it. It is still read, and never written.
/// </summary>
public static class Trash
{
    private const string Folder = Vault.InternalFolder + "/trash";
    private const string RecordSuffix = ".json";
    private const string OldIndex = "index.json";

    /// <summary>Where an item goes when nothing says where it came from.</summary>
    private const string RecoveredFolder = "Recovered";

    private static string FileOf(string id) => $"{Folder}/{id}";

    private static string RecordOf(string id) => $"{Folder}/{id}{RecordSuffix}";

    /// <summary>
    /// Move a file to the trash. Returns the item, so that the app can offer to undo it.
    ///
    /// The record is written first. Interrupted after that, the file is still in its place and the record is
    /// ignored. In the other order the file would be in the trash with its name lost.
    /// </summary>
    public static TrashItem Move(Vault vault, string path)
    {
        var segments = Vault.SplitPath(path);
        if (segments.Length > 0 && segments[0] == Vault.InternalFolder)
        {
            throw new ObscuraException($"{Vault.InternalFolder} is used by Obscura itself and stays where it is.");
        }

        var item = new TrashItem(
            "trs_" + Enc.ToB64U(ObscuraCrypto.RandomBytes(12)),
            string.Join('/', segments),
            vault.ApparentSizeOf(path),
            DateTimeOffset.UtcNow);
        var record = new JsonObject
        {
            ["version"] = 1,
            ["id"] = item.Id,
            ["originalPath"] = item.OriginalPath,
            ["size"] = item.Size,
            ["deletedAt"] = Vault.Timestamp(item.DeletedAt!.Value),
        };
        vault.WriteFile(RecordOf(item.Id), Enc.Utf8(record.ToJsonString()));
        try
        {
            vault.MoveFile(path, FileOf(item.Id));
        }
        catch
        {
            TryRemoveRecord(vault, item.Id);
            throw;
        }
        return item;
    }

    /// <summary>
    /// What is in the trash, newest first.
    ///
    /// An item is there when its file is. A record without a file is ignored: it belongs to a delete that did
    /// not finish. A file without a usable record is listed all the same, because its bytes are intact.
    /// Not being able to read the folder or a record is an error. It must not look like an empty trash.
    /// </summary>
    public static IReadOnlyList<TrashItem> List(Vault vault)
    {
        IReadOnlyList<Vault.Entry> entries;
        try
        {
            entries = vault.List(Folder);
        }
        catch (NotFoundException)
        {
            return [];
        }

        var names = entries.Where(entry => !entry.IsDirectory).Select(entry => entry.Name).ToHashSet(StringComparer.Ordinal);
        var old = names.Contains(OldIndex) ? ReadOldIndex(vault) : [];
        return entries
            .Where(entry => !entry.IsDirectory && !entry.Name.EndsWith(RecordSuffix, StringComparison.Ordinal))
            .Select(entry =>
                (names.Contains(entry.Name + RecordSuffix) ? ReadRecord(vault, entry.Name) : null)
                ?? old.GetValueOrDefault(entry.Name)
                ?? new TrashItem(entry.Name, null, entry.Size ?? 0, null))
            .OrderByDescending(item => item.DeletedAt ?? DateTimeOffset.MinValue)
            .ThenBy(item => item.Id, StringComparer.Ordinal)
            .ToList();
    }

    /// <summary>
    /// Put a file back where it was. Returns the path used: when that place is taken by now, the next free name.
    /// </summary>
    public static string Restore(Vault vault, string id)
    {
        if (!vault.Exists(FileOf(id))) throw new NotFoundException("This file is not in the trash any more.");
        var origin = (ReadRecord(vault, id) ?? ReadOldIndex(vault).GetValueOrDefault(id))?.OriginalPath;
        var path = vault.MoveFile(FileOf(id), Destination(id, origin), IfExists.Rename);
        TryRemoveRecord(vault, id);
        return path;
    }

    /// <summary>Destroy one item for good. The record goes last, so a file that will not go keeps its name.</summary>
    public static void Purge(Vault vault, string id)
    {
        vault.DeletePermanently(FileOf(id));
        TryRemoveRecord(vault, id);
    }

    /// <summary>Destroy everything in the trash. What cannot be deleted stays listed, and is returned.</summary>
    public static IReadOnlyList<Failure> Empty(Vault vault, CancellationToken cancel = default)
    {
        var failures = new List<Failure>();
        foreach (var item in List(vault))
        {
            cancel.ThrowIfCancellationRequested();
            try
            {
                Purge(vault, item.Id);
            }
            catch (Exception error) when (IsFileProblem(error))
            {
                failures.Add(new Failure(item.OriginalPath ?? item.Id, error.Message));
            }
        }
        return failures;
    }

    public sealed record FolderResult(IReadOnlyList<TrashItem> Items, IReadOnlyList<Failure> Failures);

    /// <summary>
    /// Delete a folder: move every file in it to the trash, then remove the folders.
    ///
    /// A folder stays while anything is left in it, including an entry whose name cannot be read. Removing it
    /// would put that entry out of reach for good.
    /// </summary>
    public static FolderResult MoveFolder(
        Vault vault, string path, Action<int>? onProgress = null, CancellationToken cancel = default)
    {
        var items = new List<TrashItem>();
        var failures = new List<Failure>();

        void Walk(string folder, bool top)
        {
            var before = failures.Count;
            Vault.Listing listing;
            try
            {
                listing = vault.ListDetailed(folder);
            }
            catch (Exception error) when (!top && IsFileProblem(error))
            {
                failures.Add(new Failure($"{folder}/", error.Message));
                return;
            }
            failures.AddRange(listing.Unreadable.Select(name => new Failure($"{folder}/{name}", "Its name could not be read.")));
            foreach (var entry in listing.Entries)
            {
                cancel.ThrowIfCancellationRequested();
                var child = $"{folder}/{entry.Name}";
                if (entry.IsDirectory)
                {
                    Walk(child, top: false);
                    continue;
                }
                try
                {
                    items.Add(Move(vault, child));
                    onProgress?.Invoke(items.Count);
                }
                catch (Exception error) when (IsFileProblem(error))
                {
                    failures.Add(new Failure(child, error.Message));
                }
            }
            if (failures.Count == before && !vault.RemoveEmptyFolder(folder))
            {
                failures.Add(new Failure($"{folder}/", "Something was added to this folder while it was being deleted."));
            }
        }

        Walk(string.Join('/', Vault.SplitPath(path)), top: true);
        return new FolderResult(items, failures);
    }

    /// <summary>
    /// A problem with this one file, after which the next one may still work. A locked vault and a missing
    /// folder are not: every file after that would fail the same way.
    /// </summary>
    internal static bool IsFileProblem(Exception error) =>
        error is (ObscuraException or IOException or UnauthorizedAccessException)
            and not (VaultLockedException or StorageGoneException or ManifestMissingException);

    /// <summary>
    /// The path a record names, unless it is not one a user's file can have. The record is authenticated, which
    /// proves that someone with the key wrote it and not that this code did.
    /// </summary>
    private static string Destination(string id, string? originalPath)
    {
        var segments = Vault.SplitPath(originalPath ?? "");
        var usable = segments.Length > 0 && segments[0] != Vault.InternalFolder
            && segments.All(segment => segment is not ("." or "..") && !segment.Contains('\\') && !segment.Contains('\0'));
        return usable ? string.Join('/', segments) : $"{RecoveredFolder}/{id}";
    }

    private static void TryRemoveRecord(Vault vault, string id)
    {
        try
        {
            vault.DeletePermanently(RecordOf(id));
        }
        catch (Exception error) when (error is ObscuraException or IOException or UnauthorizedAccessException)
        {
            // A record without its file is ignored, so a leftover one does no harm.
        }
    }

    private static TrashItem? ReadRecord(Vault vault, string id)
    {
        JsonObject? json;
        try
        {
            json = ParseObject(vault.ReadFile(RecordOf(id)));
        }
        catch (Exception error) when (error is IntegrityException or FormatException_ or NotFoundException)
        {
            // Damaged, or removed by another device since the listing. The file itself decides.
            return null;
        }
        return json is null ? null : ToItem(id, json);
    }

    private static Dictionary<string, TrashItem> ReadOldIndex(Vault vault)
    {
        var items = new Dictionary<string, TrashItem>(StringComparer.Ordinal);
        JsonObject? json;
        try
        {
            json = ParseObject(vault.ReadFile($"{Folder}/{OldIndex}"));
        }
        catch (Exception error) when (error is IntegrityException or FormatException_ or NotFoundException)
        {
            return items;
        }
        foreach (var node in json?["entries"] as JsonArray ?? [])
        {
            if (node is JsonObject entry && VaultManifest.Text(entry["id"]) is { } id) items[id] = ToItem(id, entry);
        }
        return items;
    }

    private static JsonObject? ParseObject(byte[] bytes)
    {
        try
        {
            return JsonNode.Parse(bytes) as JsonObject;
        }
        catch (System.Text.Json.JsonException)
        {
            return null;
        }
    }

    private static TrashItem ToItem(string id, JsonObject json) => new(
        id,
        VaultManifest.Text(json["originalPath"]),
        json["size"] is JsonValue size && size.TryGetValue(out double bytes) && bytes >= 0 ? (long)bytes : 0,
        DateTimeOffset.TryParse(
            VaultManifest.Text(json["deletedAt"]), CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) ? at : null);
}
