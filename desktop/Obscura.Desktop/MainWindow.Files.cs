using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>The vault's files: looking through them, putting some in, taking some out, and tidying up.</summary>
public partial class MainWindow
{
    /// <summary>One line of the list. <paramref name="Path"/> is where it is in the vault.</summary>
    internal sealed record Row(Vault.Entry Entry, string Path)
    {
        public string Folder => Path.LastIndexOf('/') is >= 0 and var slash ? Path[..slash] : "";
    }

    /// <summary>
    /// Folders first, then by name, 2 before 10, capitals or not. How files are shown is the app's concern; the order the
    /// vault itself gives them in is fixed so that every device agrees.
    /// </summary>
    private static readonly StringComparer ByName =
        StringComparer.Create(CultureInfo.InvariantCulture, CompareOptions.IgnoreCase | CompareOptions.NumericOrdering);

    private string _folder = "";
    private ListBox? _list;
    private TextBox? _search;

    private static string Join(string folder, string name) => folder.Length == 0 ? name : $"{folder}/{name}";

    private Vault OpenVault => _session.Vault ?? throw new VaultLockedException();

    // ── the list ─────────────────────────────────────────────────────────────

    private async void ShowFiles(string folder) => await LoadFiles(folder);

    /// <summary>Read a folder and show it. The selection moves to <paramref name="select"/> when it is given.</summary>
    private async Task LoadFiles(string folder, string? select = null)
    {
        var vault = OpenVault;
        Vault.Listing? listing = null;
        // Off the window's thread. With some thousands of files it froze for seconds, for every folder opened.
        if (!await Run("Opening the folder", async _ => listing = await Task.Run(() => vault.ListDetailed(folder)), Kind.Short)) return;

        _folder = folder;
        var rows = listing!.Entries
            .Where(entry => folder.Length > 0 || entry.Name != Vault.InternalFolder)
            .OrderBy(entry => !entry.IsDirectory).ThenBy(entry => entry.Name, ByName)
            .Select(entry => new Row(entry, Join(folder, entry.Name)))
            .ToList();
        ShowRows(rows, folder, found: null, listing.Unreadable);
        SetStatus(Summary(rows));
        if (select is not null && rows.FindIndex(row => row.Entry.Name == select) is >= 0 and var index)
        {
            _list!.SelectedIndex = index;
            _list.ScrollIntoView(index);
        }
    }

    private static string Summary(List<Row> rows)
    {
        var folders = rows.Count(row => row.Entry.IsDirectory);
        var parts = new List<string>();
        if (folders > 0) parts.Add(Ui.Count(folders, "folder"));
        if (rows.Count > folders) parts.Add($"{Ui.Count(rows.Count - folders, "file")}, {Ui.Size(rows.Sum(row => row.Entry.Size ?? 0))}");
        return parts.Count == 0 ? "Empty folder" : string.Join(", ", parts);
    }

    /// <summary>Lay the screen out around some rows: a folder's, or what a search found.</summary>
    private void ShowRows(List<Row> rows, string folder, string? found, IReadOnlyList<string> unreadable)
    {
        var searching = found is not null;
        _search = new TextBox { PlaceholderText = "Search the whole vault", Text = found, Width = 240, HorizontalAlignment = HorizontalAlignment.Right };
        AutomationProperties.SetName(_search, "Search");
        _search.OnEnter(() => Search(_search.Text ?? ""));
        _search.KeyDown += (_, e) =>
        {
            if (e.Key != Key.Escape || _dismissDialog is not null) return;
            e.Handled = true;
            ShowFiles(_folder);
        };

        var where = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        if (searching)
        {
            where.Children.Add(Ui.Button("Back to the folder", () => ShowFiles(_folder), "ghost"));
        }
        else
        {
            // Every step of the path is a way back up.
            var steps = folder.Split('/', StringSplitOptions.RemoveEmptyEntries);
            for (var i = -1; i < steps.Length; i++)
            {
                var target = string.Join('/', steps[..(i + 1)]);
                if (i >= 0) where.Children.Add(Ui.Faint("/"));
                where.Children.Add(Ui.Button(i < 0 ? "Vault" : steps[i], () => ShowFiles(target), i == steps.Length - 1 ? "crumb current" : "crumb"));
            }
        }

        if (unreadable.Count > 0)
        {
            // Named as they are on the disk, because that is where someone has to look for them.
            var names = string.Join('\n', unreadable.Take(5)) + (unreadable.Count > 5 ? $"\nand {unreadable.Count - 5} more" : "");
            var text = $"{Ui.Count(unreadable.Count, "item")} could not be read";
            where.Children.Add(new TextBlock { Text = text, Foreground = new SolidColorBrush(Palette.Bad), VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(18, 0, 8, 0) });
            where.Children.Add(Ui.Info(text,
                "The names of these files do not decrypt. Most often a sync service made them, as a copy of a file that changed on two devices. Nothing was deleted.",
                names));
        }

        var top = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto") };
        top.Children.Add(new ScrollViewer { Content = where, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Hidden, VerticalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled });
        Grid.SetColumn(_search, 1);
        top.Children.Add(_search);

        _list = new ListBox
        {
            ItemsSource = rows,
            SelectionMode = SelectionMode.Multiple,
            ItemTemplate = new FuncDataTemplate<Row>((row, _) => row is null ? null : Line(row, searching)),
        };
        AutomationProperties.SetName(_list, "Files");
        _list.ContainerPrepared += (_, e) => AutomationProperties.SetName(e.Container, rows[e.Index].Entry is { IsDirectory: true } entry ? $"{entry.Name}, folder" : rows[e.Index].Entry.Name);
        var actions = Ui.Row();
        actions.HorizontalAlignment = HorizontalAlignment.Right;
        void Selected()
        {
            actions.Children.Clear();
            foreach (var button in Actions(Selection())) actions.Children.Add(button);
        }
        _list.SelectionChanged += (_, _) => Selected();
        _list.DoubleTapped += (_, e) =>
        {
            if ((e.Source as Visual)?.DataContext is Row row) Open(row);
        };
        Selected();

        Control body = _list;
        if (rows.Count == 0)
        {
            body = new StackPanel
            {
                Spacing = 12,
                VerticalAlignment = VerticalAlignment.Center,
                HorizontalAlignment = HorizontalAlignment.Center,
                Children =
                {
                    new LockMark { State = LockState.Unlocked, Width = 56, Height = 58, HorizontalAlignment = HorizontalAlignment.Center },
                    new TextBlock { Text = searching ? "Nothing with that name" : "This folder is empty", Classes = { "title" }, HorizontalAlignment = HorizontalAlignment.Center },
                    new TextBlock { Text = searching ? "" : "Drop files or folders here", Classes = { "muted" }, HorizontalAlignment = HorizontalAlignment.Center },
                },
            };
        }

        var layout = new Grid { RowDefinitions = new RowDefinitions("Auto,*,Auto"), RowSpacing = 14 };
        layout.Children.Add(top);
        var card = new Border { Classes = { "panel", "list" }, Child = body };
        Grid.SetRow(card, 1);
        layout.Children.Add(card);
        var bottom = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), ColumnSpacing = 14 };
        bottom.Children.Add(Ui.Row(Ui.Button("Add files", AddFiles), Ui.Button("Add a folder", AddFolder, "ghost"), Ui.Button("New folder", NewFolder, "ghost")));
        Grid.SetColumn(actions, 1);
        bottom.Children.Add(actions);
        Grid.SetRow(bottom, 2);
        layout.Children.Add(bottom);
        Show(layout, Tab.Files);
        if (rows.Count == 0) return;
        // The list cannot take the cursor, only a line of it can.
        var list = _list;
        list.Loaded += (_, _) => FocusFirst(list.ContainerFromIndex(Math.Max(0, list.SelectedIndex)) ?? list);
    }

    private static Grid Line(Row row, bool showFolder)
    {
        var line = new Grid { ColumnDefinitions = new ColumnDefinitions("26,*,110,150") };
        void Put(int column, Control control)
        {
            Grid.SetColumn(control, column);
            line.Children.Add(control);
        }
        Put(0, new TextBlock
        {
            Text = row.Entry.IsDirectory ? "▸" : "◆",
            Foreground = new SolidColorBrush(row.Entry.IsDirectory ? Palette.Gold : Palette.TextFaint),
            VerticalAlignment = VerticalAlignment.Center,
        });
        var name = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        name.Children.Add(new TextBlock { Text = row.Entry.Name, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis });
        if (showFolder)
        {
            name.Children.Add(new TextBlock { Text = row.Folder.Length == 0 ? "Vault" : row.Folder, Classes = { "faint" }, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis });
        }
        Put(1, name);
        Put(2, new TextBlock { Text = row.Entry.IsDirectory ? "" : Ui.Size(row.Entry.Size), Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center });
        Put(3, new TextBlock { Text = row.Entry.IsDirectory ? "" : Ui.Date(row.Entry.Modified), Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center });
        return line;
    }

    private List<Row> Selection() => _list?.SelectedItems?.OfType<Row>().ToList() ?? [];

    private IEnumerable<Button> Actions(List<Row> chosen)
    {
        if (chosen.Count == 0) yield break;
        if (chosen is [{ Entry.IsDirectory: true } folder]) yield return Ui.Button("Open", () => Open(folder), "ghost");
        yield return Ui.Button(chosen.Count == 1 ? "Save a copy" : $"Save {chosen.Count} copies", () => SaveCopies(chosen), "ghost");
        if (chosen is [var single]) yield return Ui.Button("Rename", () => Rename(single), "ghost");
        yield return Ui.Button("Delete", () => Delete(chosen), "ghost");
    }

    private void Open(Row row)
    {
        if (row.Entry.IsDirectory) ShowFiles(row.Path);
        else SaveCopies([row]);
    }

    /// <summary>
    /// Keys on this screen. Asked before the control that has the cursor, because the list keeps Enter for itself, and
    /// wherever the cursor is, because "back" should not depend on where someone last clicked. Not while typing.
    /// </summary>
    private void OnFilesKey(KeyEventArgs e)
    {
        if (e.Source is TextBox) return;
        var chosen = Selection();
        Action? act = e switch
        {
            // On a button Enter means the button.
            { Key: Key.Enter, KeyModifiers: KeyModifiers.None } when chosen.Count == 1 && e.Source is not Button => () => Open(chosen[0]),
            { Key: Key.Delete, KeyModifiers: KeyModifiers.None } when chosen.Count > 0 => () => Delete(chosen),
            { Key: Key.F2 } when chosen.Count == 1 => () => Rename(chosen[0]),
            { Key: Key.Back } or { Key: Key.Up, KeyModifiers: KeyModifiers.Alt } when _folder.Length > 0 =>
                () => ShowFiles(_folder.LastIndexOf('/') is >= 0 and var slash ? _folder[..slash] : ""),
            { Key: Key.F, KeyModifiers: KeyModifiers.Control } => () => _search!.Focus(),
            _ => null,
        };
        if (act is null) return;
        e.Handled = true;
        act();
    }

    private async void Search(string text)
    {
        var wanted = text.Trim();
        if (wanted.Length == 0)
        {
            ShowFiles(_folder);
            return;
        }
        var vault = OpenVault;
        var rows = new List<Row>();
        var missed = 0;
        if (!await Run("Searching", running => Task.Run(() =>
        {
            void Walk(string folder)
            {
                running.Token.ThrowIfCancellationRequested();
                Vault.Listing listing;
                try
                {
                    listing = vault.ListDetailed(folder);
                }
                catch (IntegrityException) when (folder.Length > 0)
                {
                    missed++;
                    return;
                }
                missed += listing.Unreadable.Count;
                foreach (var entry in listing.Entries)
                {
                    if (folder.Length == 0 && entry.Name == Vault.InternalFolder) continue;
                    var path = Join(folder, entry.Name);
                    if (entry.Name.Contains(wanted, StringComparison.InvariantCultureIgnoreCase)) rows.Add(new Row(entry, path));
                    if (entry.IsDirectory) Walk(path);
                }
            }
            Walk("");
        }))) return;
        ShowRows([.. rows.OrderBy(row => row.Path, ByName)], _folder, wanted, []);
        SetStatus($"{Ui.Count(rows.Count, "match", "matches")}{(missed > 0 ? $", {Ui.Count(missed, "item")} could not be read" : "")}");
    }

    // ── putting files in ─────────────────────────────────────────────────────

    private async void AddFiles()
    {
        IReadOnlyList<string> files = [];
        if (await Run("Choosing files", async _ => files = await Pickers.Files("Add to the vault"), Kind.Dialog)) Add(files);
    }

    private async void AddFolder()
    {
        string? folder = null;
        if (await Run("Choosing a folder", async _ => folder = await Pickers.Folder("Add to the vault"), Kind.Dialog) && folder is not null) Add([folder]);
    }

    private void SetUpDrop()
    {
        DragDrop.SetAllowDrop(this, true);
        AddHandler(DragDrop.DragOverEvent, (_, e) =>
        {
            e.DragEffects = CanDrop && e.DataTransfer.Contains(DataFormat.File) ? DragDropEffects.Copy : DragDropEffects.None;
        });
        AddHandler(DragDrop.DropEvent, (_, e) =>
        {
            if (!CanDrop || e.DataTransfer.TryGetFiles() is not { } items) return;
            try
            {
                Add([.. items.Select(SystemPickers.LocalPath)]);
            }
            catch (ObscuraException error)
            {
                Notify(error.Message, bad: true);
            }
        });
    }

    private bool CanDrop => _tab == Tab.Files && IsOpen && _running is null && _dismissDialog is null;

    /// <summary>What to do about a file whose name is taken, for one of them or for all.</summary>
    private enum Clash { KeepBoth, Replace, Skip }

    /// <summary>
    /// Encrypt files and folders into the folder on the screen.
    ///
    /// One file that cannot be read does not stop the others. A taken name is asked about, because the file already there
    /// may be the only copy, and replacing it puts the old one in the trash.
    /// </summary>
    private async void Add(IReadOnlyList<string> paths)
    {
        if (paths.Count == 0) return;
        var vault = OpenVault;
        var folder = _folder;
        var added = new List<string>();
        var failures = new List<Failure>();
        var total = 0;
        await Run("Looking at the files", async running =>
        {
            var incoming = await Task.Run(() => Incoming.Scan(paths, folder, _session.FolderPath, running.Token));
            failures.AddRange(incoming.Skipped);
            total = incoming.Files.Count + incoming.Skipped.Count;
            running.Expect(incoming.Files.Sum(file => file.Size));
            Clash? forAll = null;
            foreach (var file in incoming.Files)
            {
                running.Doing = $"Adding {added.Count + failures.Count + 1} of {Ui.Count(total, "file")}";
                try
                {
                    var taken = await Task.Run(() => vault.Exists(file.Target));
                    var clash = !taken ? Clash.KeepBoth : forAll ?? await AskClash(file.Target, incoming.Files.Count > 1, all => forAll = all);
                    if (clash == Clash.Skip)
                    {
                        running.Advance(file.Size);
                        total--;
                        continue;
                    }
                    added.Add(await Task.Run(() => AddOne(vault, file, clash == Clash.Replace && taken, running)));
                }
                catch (Exception error) when (IsFileProblem(error))
                {
                    failures.Add(new Failure(file.Source, Explain.Error(error)));
                }
            }
            // An empty folder is part of what was dropped too.
            await Task.Run(() =>
            {
                foreach (var made in incoming.Folders) vault.MkdirP(made);
            });
        });
        if (!IsOpen) return;

        var stopped = Notice.IsVisible ? NoticeText.Text : null;
        await LoadFiles(folder, select: added is [var only] && !only[(folder.Length == 0 ? 0 : folder.Length + 1)..].Contains('/') ? only.Split('/')[^1] : null);
        ReportBatch(added.Count, "added", failures, stopped);
    }

    private static string AddOne(Vault vault, IncomingFile file, bool replace, Running running)
    {
        // Shared with whoever has it open. What is on the disk is what gets stored, and if it changes on the way
        // nothing is.
        using var source = new FileStream(file.Source, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        using var metered = new MeteredStream(source, read => running.Advance(read), running.Token);
        var stored = vault.WriteFile(file.Target, metered, source.Length, IfExists.Rename);
        if (!replace) return stored;
        // The new one is in the vault before the old one leaves its place. Stopped at any point, both are there.
        Trash.Move(vault, file.Target);
        return vault.MoveFile(stored, file.Target);
    }

    private async Task<Clash> AskClash(string target, bool more, Action<Clash> forAll)
    {
        var everywhere = new CheckBox { Content = "Do the same for the others", IsVisible = more };
        var answer = await Dialog<Clash?>(finish =>
        {
            void Answer(Clash clash)
            {
                if (everywhere.IsChecked == true) forAll(clash);
                finish(clash);
            }
            var keep = Ui.Button("Keep both", () => Answer(Clash.KeepBoth));
            return (DialogBody("This name is taken", Ui.Muted($"There is already a file called {target.Split('/')[^1]} here. If you replace it, the old one goes to the trash."),
                everywhere, Ui.Row(keep, Ui.Button("Replace", () => Answer(Clash.Replace), "ghost"), Ui.Button("Skip", () => Answer(Clash.Skip), "ghost"))), keep);
        });
        return answer ?? throw new OperationCanceledException();
    }

    /// <summary>A problem with one file, after which the next one may still work.</summary>
    private static bool IsFileProblem(Exception error) =>
        error is not (OperationCanceledException or VaultLockedException or StorageGoneException or ManifestMissingException);

    /// <summary>Say how a batch went. Everything that did not work is named, up to a handful.</summary>
    private void ReportBatch(int done, string verb, IReadOnlyList<Failure> failures, string? stopped, string? action = null, Action? act = null)
    {
        var parts = new List<string>();
        if (done > 0 || (failures.Count == 0 && stopped is null)) parts.Add($"{Ui.Count(done, "file")} {verb}.");
        if (failures.Count > 0)
        {
            var named = failures.Take(5).Select(failure => $"\n{Path.GetFileName(Path.TrimEndingDirectorySeparator(failure.Path))}: {failure.Reason}");
            parts.Add($"{Ui.Count(failures.Count, "item")} not {verb}:{string.Concat(named)}{(failures.Count > 5 ? $"\nand {failures.Count - 5} more." : "")}");
        }
        if (stopped is not null) parts.Add(stopped);
        Notify(string.Join(' ', parts), bad: failures.Count > 0, action, act);
    }

    // ── taking files out ─────────────────────────────────────────────────────

    private async void SaveCopies(List<Row> chosen)
    {
        var vault = OpenVault;
        var single = chosen is [{ Entry.IsDirectory: false } file] ? file : null;
        if (await AskWhere(() => single is not null
                ? Pickers.SaveAs("Save a decrypted copy", Outgoing.SafeName(single.Entry.Name))
                : Pickers.Folder("Save decrypted copies")) is not { } target) return;

        var saved = 0;
        var failures = new List<Failure>();
        var finished = await Run("Saving", running => Task.Run(() =>
        {
            void One(Row row, string path)
            {
                running.Doing = $"Saving {row.Entry.Name}";
                try
                {
                    Outgoing.Write(path, stream => vault.ReadTo(row.Path, new MeteredStream(stream, written => running.Advance(written), running.Token)));
                    saved++;
                }
                catch (Exception error) when (IsFileProblem(error) && single is null)
                {
                    failures.Add(new Failure(row.Path, Explain.Error(error)));
                }
            }

            // Next to what is there already, never over it. The person chose a folder, not each name in it.
            static string Free(string folder, string name) =>
                Path.Combine(folder, ObscuraCrypto.FreeName(Outgoing.SafeName(name), taken => Path.Exists(Path.Combine(folder, taken))));

            void Many(IEnumerable<Row> rows, string folder)
            {
                foreach (var row in rows)
                {
                    running.Token.ThrowIfCancellationRequested();
                    if (!row.Entry.IsDirectory)
                    {
                        One(row, Free(folder, row.Entry.Name));
                        continue;
                    }
                    var into = Directory.CreateDirectory(Free(folder, row.Entry.Name)).FullName;
                    var listing = vault.ListDetailed(row.Path);
                    failures.AddRange(listing.Unreadable.Select(name => new Failure(name, "Its name could not be read.")));
                    Many(listing.Entries.Select(entry => new Row(entry, Join(row.Path, entry.Name))), into);
                }
            }

            // How much is in a folder is not known before it is through.
            if (!chosen.Exists(row => row.Entry.IsDirectory)) running.Expect(chosen.Sum(row => row.Entry.Size ?? 0));
            if (single is not null) One(single, target);
            else Many(chosen, target);
        }));
        if (!IsOpen || (!finished && single is not null)) return;
        ReportBatch(saved, "saved", failures, finished ? null : NoticeText.Text);
    }

    // ── tidying up ───────────────────────────────────────────────────────────

    private async void NewFolder()
    {
        var vault = OpenVault;
        var folder = _folder;
        var name = "";
        var made = await AskName("New folder", "", "Create", async typed =>
        {
            name = typed;
            var taken = (await Task.Run(() => vault.List(folder))).Any(entry => entry.IsDirectory && entry.Name == typed);
            if (taken) return $"There is already a folder called {typed}.";
            if (typed.Contains('/')) return "A name cannot contain a slash.";
            await Task.Run(() => vault.MkdirP(Join(folder, typed)));
            return null;
        });
        if (made == true) await LoadFiles(folder, select: name);
    }

    private async void Rename(Row row)
    {
        var vault = OpenVault;
        var dot = row.Entry.Name.LastIndexOf('.');
        var name = row.Entry.Name;
        var renamed = await AskName("Rename", name, "Rename", async typed =>
        {
            if (typed == row.Entry.Name) return null;
            if (typed.Contains('/')) return "A name cannot contain a slash.";
            name = typed;
            await Task.Run(() =>
            {
                if (row.Entry.IsDirectory) vault.RenameFolder(row.Path, Join(row.Folder, typed));
                else vault.MoveFile(row.Path, Join(row.Folder, typed));
            });
            return null;
        }, select: row.Entry.IsDirectory || dot <= 0 ? -1 : dot);
        if (renamed == true && IsOpen) await LoadFiles(row.Folder, select: name);
    }

    private async void Delete(List<Row> chosen)
    {
        var vault = OpenVault;
        var folder = _folder;
        var items = new List<TrashItem>();
        var failures = new List<Failure>();
        var finished = await Run("Deleting", running => Task.Run(() =>
        {
            foreach (var row in chosen)
            {
                running.Token.ThrowIfCancellationRequested();
                try
                {
                    if (row.Entry.IsDirectory)
                    {
                        var before = items.Count;
                        var result = Trash.MoveFolder(vault, row.Path, count => running.Doing = $"Deleting, {Ui.Count(before + count, "file")} so far", running.Token);
                        items.AddRange(result.Items);
                        failures.AddRange(result.Failures);
                    }
                    else
                    {
                        items.Add(Trash.Move(vault, row.Path));
                    }
                }
                catch (Exception error) when (IsFileProblem(error))
                {
                    failures.Add(new Failure(row.Path, Explain.Error(error)));
                }
            }
        }));
        if (!IsOpen) return;
        var stopped = finished ? null : NoticeText.Text;
        await LoadFiles(folder);
        ReportBatch(items.Count, "moved to the trash", failures, stopped, items.Count > 0 ? "Undo" : null, items.Count > 0 ? () => Undo(items, folder) : null);
    }

    private async void Undo(List<TrashItem> items, string folder)
    {
        var vault = OpenVault;
        if (await Run("Restoring", running => Task.Run(() =>
        {
            foreach (var item in items)
            {
                running.Token.ThrowIfCancellationRequested();
                Trash.Restore(vault, item.Id);
            }
        }))) await LoadFiles(folder);
    }
}
