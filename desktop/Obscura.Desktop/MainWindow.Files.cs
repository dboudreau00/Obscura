using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;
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
    private TextBox? _search;

    /// <summary>The lists of the page. What is chosen in any of them is what the actions are for.</summary>
    private readonly List<ListBox> _lists = [];

    /// <summary>Show the same page once more, after something has changed, and choose the file at this path if it is there.</summary>
    private Func<string?, Task> _again = _ => Task.CompletedTask;

    private static string Join(string folder, string name) => folder.Length == 0 ? name : $"{folder}/{name}";

    private Vault OpenVault => _session.Vault ?? throw new VaultLockedException();

    // ── the list ─────────────────────────────────────────────────────────────

    private async void ShowFiles(string folder) => await LoadFiles(folder);

    /// <summary>Read a folder and show it. <paramref name="select"/> is the path of what to choose in it.</summary>
    private async Task LoadFiles(string folder, string? select = null)
    {
        var vault = OpenVault;
        Vault.Listing? listing = null;
        // Off the window's thread. With some thousands of files it froze for seconds, for every folder opened.
        if (!await Run("Opening the folder", async _ => listing = await Task.Run(() => vault.ListDetailed(folder)), Kind.Short)) return;

        _folder = folder;
        _again = path => LoadFiles(folder, path);
        var rows = listing!.Entries
            .Where(entry => folder.Length > 0 || entry.Name != Vault.InternalFolder)
            .OrderBy(entry => !entry.IsDirectory).ThenBy(entry => entry.Name, ByName)
            .Select(entry => new Row(entry, Join(folder, entry.Name)))
            .ToList();
        var list = ShowRows(rows, folder, found: null, listing.Unreadable);
        SetStatus(Summary(rows));
        if (select is not null && rows.FindIndex(row => row.Path == select) is >= 0 and var index)
        {
            list.SelectedIndex = index;
            list.ScrollIntoView(index);
        }
        // The files are on the screen. Now the photos, and how many files are in each folder.
        ReadIndexQuietly();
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
    private ListBox ShowRows(List<Row> rows, string folder, string? found, IReadOnlyList<string> unreadable)
    {
        _lists.Clear();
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

        var list = RowList(rows, searching);
        _lists.Add(list);
        Control body = rows.Count == 0 ? Empty(searching ? "Nothing with that name" : "This folder is empty", searching ? "" : "Drop files or folders here") : list;

        var layout = new Grid { RowDefinitions = new RowDefinitions("Auto,Auto,*,Auto") };
        layout.Children.Add(top);
        top.Margin = new Thickness(0, 0, 0, 14);
        if (!searching && folder.Length == 0)
        {
            var latest = LatestPhotos();
            latest.Margin = new Thickness(0, 0, 0, 14);
            Grid.SetRow(latest, 1);
            layout.Children.Add(latest);
        }
        var card = new Border { Classes = { "panel", "list" }, Child = body };
        Grid.SetRow(card, 2);
        layout.Children.Add(card);
        var bottom = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*"), ColumnSpacing = 14, Margin = new Thickness(0, 14, 0, 0) };
        bottom.Children.Add(Ui.Row(Ui.Button("Add files", AddFiles), Ui.Button("Add a folder", AddFolder, "ghost"), Ui.Button("New folder", NewFolder, "ghost")));
        var actions = ActionBar();
        Grid.SetColumn(actions, 1);
        bottom.Children.Add(actions);
        Grid.SetRow(bottom, 3);
        layout.Children.Add(bottom);
        Show(layout, Tab.Files);
        if (rows.Count > 0) FocusList(list);
        return list;
    }

    /// <summary>The list cannot take the cursor, only a line of it can.</summary>
    private void FocusList(ListBox list) => list.Loaded += (_, _) =>
        FocusFirst(list.ContainerFromIndex(list.SelectedIndex >= 0 ? list.SelectedIndex : list.Items.ToList().FindIndex(item => item is Row)) ?? list);

    private ListBox RowList(IReadOnlyList<Row> rows, bool showFolder)
    {
        var list = new ListBox
        {
            ItemsSource = rows,
            SelectionMode = SelectionMode.Multiple,
            ItemTemplate = new FuncDataTemplate<Row>((row, _) => row is null ? null : Line(row, showFolder)),
        };
        AutomationProperties.SetName(list, "Files");
        list.ContainerPrepared += (_, e) => AutomationProperties.SetName(e.Container, rows[e.Index].Entry is { IsDirectory: true } entry ? $"{entry.Name}, folder" : rows[e.Index].Entry.Name);
        return list;
    }

    private static StackPanel Empty(string title, string detail) => new()
    {
        Spacing = 12,
        VerticalAlignment = VerticalAlignment.Center,
        HorizontalAlignment = HorizontalAlignment.Center,
        Children =
        {
            new LockMark { State = LockState.Unlocked, Width = 56, Height = 58, HorizontalAlignment = HorizontalAlignment.Center },
            new TextBlock { Text = title, Classes = { "title" }, HorizontalAlignment = HorizontalAlignment.Center },
            new TextBlock { Text = detail, Classes = { "muted" }, HorizontalAlignment = HorizontalAlignment.Center, IsVisible = detail.Length > 0 },
        },
    };

    /// <summary>The actions for what is chosen in the lists of the page. Call it when the lists are there.</summary>
    private WrapPanel ActionBar()
    {
        var actions = Ui.Row();
        actions.HorizontalAlignment = HorizontalAlignment.Right;
        void Selected()
        {
            actions.Children.Clear();
            foreach (var (text, act) in Actions(Selection())) actions.Children.Add(Ui.Button(text, act, "ghost"));
        }
        foreach (var list in _lists)
        {
            // Asked before the list chooses. When it tells that it has, the keys may be up again.
            list.AddHandler(PointerPressedEvent, (_, e) => _choosingMore = AddsToSelection(e.KeyModifiers) || On<Tick>(e.Source), RoutingStrategies.Tunnel);
            list.SelectionChanged += (_, _) =>
            {
                // Two lists on one page choose like one: a plain click in this one ends what was chosen in the other.
                if (!_choosingMore && list.SelectedItems!.Count > 0)
                {
                    foreach (var other in _lists.Where(other => other != list && other.SelectedItems!.Count > 0)) other.SelectedItems!.Clear();
                }
                Selected();
            };
            list.DoubleTapped += (_, e) =>
            {
                if (!On<Button>(e.Source) && (e.Source as Visual)?.DataContext is Row row) Open(row);
            };
            // The right button has chosen the line under it by now, unless that was one of several already.
            list.ContextRequested += (sender, e) =>
            {
                if (Selection().Count == 0 || (e.Source as Visual)?.FindAncestorOfType<ListBoxItem>(includeSelf: true) is not { } line) return;
                e.Handled = true;
                Menu(Selection()).ShowAt(line, showAtPointer: e.TryGetPosition(line, out _));
            };
        }
        Selected();
        return actions;
    }

    private bool _choosingMore;

    /// <summary>With one of these keys down, a click or an arrow adds to what is chosen instead of replacing it.</summary>
    private static bool AddsToSelection(KeyModifiers keys) => (keys & (KeyModifiers.Control | KeyModifiers.Shift | KeyModifiers.Meta)) != 0;

    private static bool On<T>(object? source) where T : class => (source as Visual)?.FindAncestorOfType<T>(includeSelf: true) is not null;

    /// <summary>The same actions as a menu.</summary>
    private MenuFlyout Menu(List<Row> chosen)
    {
        var menu = new MenuFlyout { Placement = PlacementMode.BottomEdgeAlignedRight };
        foreach (var (text, act) in Actions(chosen))
        {
            var item = new MenuItem { Header = text };
            item.Click += (_, _) => act();
            menu.Items.Add(item);
        }
        return OpenMenu = menu;
    }

    /// <summary>The menu that was opened last. It is a window of its own, so it has to be closed when the vault is locked.</summary>
    internal MenuFlyout? OpenMenu { get; private set; }

    /// <summary>The dots at the end of a line. For all that is chosen when the line is part of it, and else for this one alone.</summary>
    private Button MenuButton(Row row)
    {
        Button button = null!;
        button = new Button { Content = Ui.Icon(Icons.More), Classes = { "dots" }, Focusable = false };
        button.Click += (_, _) =>
        {
            if (button.FindAncestorOfType<ListBoxItem>() is { IsSelected: false } line)
            {
                foreach (var list in _lists) list.SelectedItems!.Clear();
                line.IsSelected = true;
            }
            Menu(Selection()).ShowAt(button);
        };
        AutomationProperties.SetName(button, $"Actions for {row.Entry.Name}");
        return button;
    }

    /// <summary>How many files are in a folder, as soon as that is known.</summary>
    private void ShowCount(TextBlock text, string folder)
    {
        void Arrived()
        {
            if (_index is { } index) text.Text = Ui.Count(index.CountIn(folder), "file");
        }
        text.AttachedToVisualTree += (_, _) =>
        {
            Arrived();
            Indexed += Arrived;
        };
        text.DetachedFromVisualTree += (_, _) => Indexed -= Arrived;
    }

    private Grid Line(Row row, bool showFolder)
    {
        var line = new Grid { ColumnDefinitions = new ColumnDefinitions("34,*,110,150,40") };
        void Put(int column, Control control)
        {
            Grid.SetColumn(control, column);
            line.Children.Add(control);
        }
        var icon = Ui.Icon(row.Entry.IsDirectory ? Icons.Folder : VaultIndex.MediumOf(row.Path) switch
        {
            Medium.Photo => Icons.Photo,
            Medium.Video => Icons.Video,
            _ => Icons.Document,
        });
        // The mark lies on the icon and takes its place under the mouse and while the line is chosen.
        Put(0, new Panel { Classes = { "kind" }, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center, Children = { icon, new Tick() } });
        var name = new StackPanel { VerticalAlignment = VerticalAlignment.Center };
        name.Children.Add(new TextBlock { Text = row.Entry.Name, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis });
        if (showFolder)
        {
            name.Children.Add(new TextBlock { Text = row.Folder.Length == 0 ? "Vault" : row.Folder, Classes = { "faint" }, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis });
        }
        Put(1, name);
        var size = new TextBlock { Text = row.Entry.IsDirectory ? "" : Ui.Size(row.Entry.Size), Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center };
        if (row.Entry.IsDirectory) ShowCount(size, row.Path);
        Put(2, size);
        Put(3, new TextBlock { Text = row.Entry.IsDirectory ? "" : Ui.Date(row.Entry.Modified), Classes = { "faint" }, TextAlignment = TextAlignment.Right, VerticalAlignment = VerticalAlignment.Center });
        var end = row.Entry.IsDirectory ? Ui.Icon(Icons.Next, 16) : MenuButton(row);
        end.HorizontalAlignment = HorizontalAlignment.Right;
        end.VerticalAlignment = VerticalAlignment.Center;
        Put(4, end);
        return line;
    }

    private List<Row> Selection() => [.. _lists.SelectMany(list => list.SelectedItems!.OfType<Row>()).DistinctBy(row => row.Path)];

    private IEnumerable<(string Text, Action Act)> Actions(List<Row> chosen)
    {
        if (chosen.Count == 0) yield break;
        if (chosen is [var one] && (one.Entry.IsDirectory || VaultIndex.MediumOf(one.Path) == Medium.Photo)) yield return ("Open", () => Open(one));
        yield return (chosen.Count == 1 ? "Save a copy" : $"Save {chosen.Count} copies", () => SaveCopies(chosen));
        if (chosen is [var single]) yield return ("Rename", () => Rename(single));
        yield return ("Delete", () => Delete(chosen));
    }

    private void Open(Row row)
    {
        if (row.Entry.IsDirectory) ShowFiles(row.Path);
        else if (VaultIndex.MediumOf(row.Path) == Medium.Photo) ShowPicture(row);
        else SaveCopies([row]);
    }

    /// <summary>
    /// Keys on this screen. Asked before the control that has the cursor, because the list keeps Enter for itself, and
    /// wherever the cursor is, because "back" should not depend on where someone last clicked. Not while typing.
    /// </summary>
    private void OnFilesKey(KeyEventArgs e)
    {
        if (e.Source is TextBox) return;
        _choosingMore = AddsToSelection(e.KeyModifiers);
        var chosen = Selection();
        Action? act = e switch
        {
            // On a button Enter means the button.
            { Key: Key.Enter, KeyModifiers: KeyModifiers.None } when chosen.Count == 1 && e.Source is not Button => () => Open(chosen[0]),
            { Key: Key.Delete, KeyModifiers: KeyModifiers.None } when chosen.Count > 0 => () => Delete(chosen),
            { Key: Key.F2 } when chosen.Count == 1 => () => Rename(chosen[0]),
            { Key: Key.Back } or { Key: Key.Up, KeyModifiers: KeyModifiers.Alt } when _tab == Tab.Files && _folder.Length > 0 =>
                () => ShowFiles(_folder.LastIndexOf('/') is >= 0 and var slash ? _folder[..slash] : ""),
            { Key: Key.F, KeyModifiers: KeyModifiers.Control } when _tab == Tab.Files => () => _search!.Focus(),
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

        VaultChanged();
        var stopped = Notice.IsVisible ? NoticeText.Text : null;
        await LoadFiles(folder, select: added is [var only] ? only : null);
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
        if (made != true || !IsOpen) return;
        VaultChanged();
        await LoadFiles(folder, select: Join(folder, name));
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
        if (renamed != true || !IsOpen) return;
        VaultChanged();
        // Found by a search it is shown where it is. On the pages of the whole vault it stays on the page.
        var now = Join(row.Folder, name);
        await (_tab == Tab.Files ? LoadFiles(row.Folder, select: now) : _again(now));
    }

    private async void Delete(List<Row> chosen)
    {
        var vault = OpenVault;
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
        VaultChanged();
        var stopped = finished ? null : NoticeText.Text;
        await _again(null);
        ReportBatch(items.Count, "moved to the trash", failures, stopped, items.Count > 0 ? "Undo" : null, items.Count > 0 ? () => Undo(items) : null);
    }

    private async void Undo(List<TrashItem> items)
    {
        var vault = OpenVault;
        if (!await Run("Restoring", running => Task.Run(() =>
        {
            foreach (var item in items)
            {
                running.Token.ThrowIfCancellationRequested();
                Trash.Restore(vault, item.Id);
            }
        })) || !IsOpen) return;
        VaultChanged();
        // Whatever page is open by now. On the trash it is the list there.
        await (_tab == Tab.Trash ? LoadTrash() : _again(null));
    }
}
