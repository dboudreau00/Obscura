using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Layout;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>Deleted files, on their way back or out.</summary>
public partial class MainWindow
{
    private async void ShowTrash() => await LoadTrash();

    private async Task LoadTrash()
    {
        var vault = OpenVault;
        IReadOnlyList<TrashItem> items = [];
        if (!await Run("Opening the trash", async _ => items = await Task.Run(() => Trash.List(vault)), Kind.Short)) return;

        BeginLists(ChosenItems);
        if (items.Count == 0)
        {
            ShowLists(Tab.Trash, "", Ui.Head("Trash"), [], Empty("The trash is empty"), _ => 0);
            return;
        }
        var list = new ListBox
        {
            ItemsSource = items,
            SelectionMode = SelectionMode.Multiple,
            ItemTemplate = new FuncDataTemplate<TrashItem>((item, _) => item is null ? null : TrashLine(item)),
        };
        AutomationProperties.SetName(list, "Trash");
        list.ContainerPrepared += (_, e) => AutomationProperties.SetName(e.Container, items[e.Index].OriginalPath ?? "Unknown name");
        list.KeyDown += (_, e) =>
        {
            if (e.Key != Key.Delete || Chosen<TrashItem>() is not { Count: > 0 } chosen) return;
            e.Handled = true;
            PurgeItems(chosen);
        };
        OnPage(list);
        var bar = ActionBar($"{Ui.Count(items.Count, "file")}, {Ui.Size(items.Sum(item => item.Size))}", new Act("Empty the trash", Icons.Trash, () => PurgeItems(items), "danger"));
        var card = ListCard(null, list);
        card.VerticalAlignment = VerticalAlignment.Top;
        ShowLists(Tab.Trash, "", Ui.Head("Trash"), [bar], card, _ => 172);
    }

    private Choice? ChosenItems()
    {
        var chosen = Chosen<TrashItem>();
        if (chosen.Count == 0) return null;
        Act[] acts = [new("Restore", Icons.Restore, () => RestoreItems(chosen), ""), new("Delete for good", Icons.Trash, () => PurgeItems(chosen), "danger")];
        var size = Ui.Size(chosen.Sum(item => item.Size));
        return chosen is [var one] ? new Choice(NameAndFolder(one).Name, size, acts) : new Choice(Ui.Count(chosen.Count, "file"), size, acts);
    }

    /// <summary>A file whose record is lost is still a file. It comes back under a name of its own.</summary>
    private static (string Name, string Folder) NameAndFolder(TrashItem item)
    {
        var path = item.OriginalPath ?? $"Unknown name ({item.Id})";
        var slash = path.LastIndexOf('/');
        return (path[(slash + 1)..], slash < 0 ? "Vault" : path[..slash]);
    }

    private Grid TrashLine(TrashItem item)
    {
        var (name, folder) = NameAndFolder(item);
        var icon = VaultIndex.MediumOf(name) switch { Medium.Photo => Icons.Photo, Medium.Video => Icons.Video, _ => Icons.Document };
        var deleted = Cell(item.DeletedAt is null ? "" : $"deleted {Ui.Date(item.DeletedAt)}", 170, "date");
        var dots = MenuButton(name);
        dots.Margin = new Thickness(6, 0, 2, 0);
        return Line(Sort(icon), name, folder, Cell(Ui.Size(item.Size), 62), deleted, dots);
    }

    private async void RestoreItems(IReadOnlyList<TrashItem> items)
    {
        var vault = OpenVault;
        var restored = new List<string>();
        var failures = new List<Failure>();
        var finished = await Run("Restoring", running => EachItem(items, running, item => restored.Add(Trash.Restore(vault, item.Id)), failures));
        if (!IsOpen) return;
        VaultChanged();
        var stopped = finished ? null : NoticeText.Text;
        await LoadTrash();
        if (restored is [var only] && failures.Count == 0) Notify($"Restored to {only}.");
        else ReportBatch(restored.Count, "restored", failures, stopped);
    }

    private async void PurgeItems(IReadOnlyList<TrashItem> items)
    {
        var vault = OpenVault;
        var answer = await Ask(
            items.Count == 1 ? "Delete this file for good?" : $"Delete {items.Count} files for good?",
            "They cannot be brought back, not even by you.".Replace("They", items.Count == 1 ? "It" : "They"),
            "Keep", "Delete for good");
        if (answer != 1 || !IsOpen) return;
        var done = 0;
        var failures = new List<Failure>();
        var finished = await Run("Deleting for good", running => EachItem(items, running, item =>
        {
            Trash.Purge(vault, item.Id);
            done++;
        }, failures));
        if (!IsOpen) return;
        var stopped = finished ? null : NoticeText.Text;
        await LoadTrash();
        ReportBatch(done, "deleted for good", failures, stopped);
    }

    private static Task EachItem(IReadOnlyList<TrashItem> items, Running running, Action<TrashItem> act, List<Failure> failures) => Task.Run(() =>
    {
        running.Expect(items.Count);
        foreach (var item in items)
        {
            running.Token.ThrowIfCancellationRequested();
            try
            {
                act(item);
            }
            catch (Exception error) when (IsFileProblem(error))
            {
                failures.Add(new Failure(item.OriginalPath ?? item.Id, Explain.Error(error)));
            }
            running.Advance(1);
        }
    });
}
