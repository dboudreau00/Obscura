using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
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

        var list = new ListBox
        {
            ItemsSource = items,
            SelectionMode = SelectionMode.Multiple,
            ItemTemplate = new FuncDataTemplate<TrashItem>((item, _) => item is null ? null : TrashLine(item)),
        };
        AutomationProperties.SetName(list, "Trash");
        list.ContainerPrepared += (_, e) => AutomationProperties.SetName(e.Container, items[e.Index].OriginalPath ?? "Unknown name");
        List<TrashItem> Chosen() => list.SelectedItems?.OfType<TrashItem>().ToList() ?? [];

        var actions = Ui.Row();
        void Selected()
        {
            actions.Children.Clear();
            var chosen = Chosen();
            if (chosen.Count > 0)
            {
                actions.Children.Add(Ui.Button("Restore", () => RestoreItems(chosen)));
                actions.Children.Add(Ui.Button("Delete for good", () => PurgeItems(chosen), "ghost"));
            }
            else if (items.Count > 0)
            {
                actions.Children.Add(Ui.Button("Empty the trash", () => PurgeItems(items), "ghost"));
            }
        }
        list.SelectionChanged += (_, _) => Selected();
        list.KeyDown += (_, e) =>
        {
            if (e.Key != Key.Delete || Chosen() is not { Count: > 0 } chosen) return;
            e.Handled = true;
            PurgeItems(chosen);
        };
        Selected();

        Control body = items.Count > 0 ? list : new TextBlock
        {
            Text = "The trash is empty",
            Classes = { "title" },
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
        };
        var layout = new Grid { RowDefinitions = new RowDefinitions("*,Auto"), RowSpacing = 14 };
        layout.Children.Add(new Border { Classes = { "panel", "list" }, Child = body });
        var bottom = new Border { Child = actions, MinHeight = 38 };
        Grid.SetRow(bottom, 1);
        layout.Children.Add(bottom);
        Show(layout, Tab.Trash);
        if (items.Count > 0) FocusFirst(list);
        SetStatus(items.Count == 0 ? "" : $"{Ui.Count(items.Count, "file")}, {Ui.Size(items.Sum(item => item.Size))}");
    }

    private static Grid TrashLine(TrashItem item)
    {
        var line = new Grid { ColumnDefinitions = new ColumnDefinitions("*,110,190") };
        void Put(int column, Control control)
        {
            Grid.SetColumn(control, column);
            line.Children.Add(control);
        }
        // A file whose record is lost is still a file. It comes back under a name of its own.
        var path = item.OriginalPath ?? $"Unknown name ({item.Id})";
        var slash = path.LastIndexOf('/');
        Put(0, new StackPanel
        {
            Children =
            {
                new TextBlock { Text = path[(slash + 1)..], TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis },
                new TextBlock { Text = slash < 0 ? "Vault" : path[..slash], Classes = { "faint" }, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis },
            },
        });
        Put(1, new TextBlock { Text = Ui.Size(item.Size), Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center });
        Put(2, new TextBlock { Text = item.DeletedAt is null ? "" : $"deleted {Ui.Date(item.DeletedAt)}", Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center });
        return line;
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
