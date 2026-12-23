using Avalonia.Controls;
using Avalonia.Platform.Storage;

namespace Obscura.Desktop;

/// <summary>
/// The system's file dialogs, as paths.
///
/// Behind an interface because nothing can click a system dialog in a test, and the interesting part is what the app
/// does with the answer: a file that is locked, a target that is read-only, a name that is too long.
/// </summary>
internal interface IPickers
{
    Task<string?> Folder(string title);
    Task<IReadOnlyList<string>> Files(string title, bool many = true);
    Task<string?> SaveAs(string title, string suggestedName);
}

internal sealed class SystemPickers(TopLevel window) : IPickers
{
    public async Task<string?> Folder(string title)
    {
        var picked = await window.StorageProvider.OpenFolderPickerAsync(new FolderPickerOpenOptions { Title = title });
        return picked.Count == 0 ? null : LocalPath(picked[0]);
    }

    public async Task<IReadOnlyList<string>> Files(string title, bool many = true)
    {
        var picked = await window.StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions { Title = title, AllowMultiple = many });
        return picked.Select(LocalPath).ToList();
    }

    public async Task<string?> SaveAs(string title, string suggestedName)
    {
        var picked = await window.StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
        {
            Title = title,
            SuggestedFileName = suggestedName,
            DefaultExtension = Path.GetExtension(suggestedName).TrimStart('.'),
        });
        return picked is null ? null : LocalPath(picked);
    }

    /// <summary>A phone or a camera shows up in the dialog too, and has no path. Saying so beats doing nothing.</summary>
    internal static string LocalPath(IStorageItem item) => item.TryGetLocalPath()
        ?? throw new Core.ObscuraException($"{item.Name} is not on a disk of this computer. Copy it to a folder first.");
}
