using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Threading;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>The photos and documents of the whole vault, and a look at one picture.</summary>
public partial class MainWindow
{
    // ── the whole vault by name ──────────────────────────────────────────────

    private VaultIndex? _index;
    private DateTimeOffset _indexedAt;
    private bool _changed;
    private CancellationTokenSource? _indexing;
    private Task<VaultIndex>? _reading;

    /// <summary>What is in the index has just arrived or changed.</summary>
    private event Action? Indexed;

    private Thumbnails? _thumbnails;

    /// <summary>Null while the vault is locked. One that has just been opened starts without any.</summary>
    internal Thumbnails? Thumbnails => _session.Vault is { } vault ? _thumbnails ??= new Thumbnails(vault) : null;

    /// <summary>Something in the vault is different now. Its index is read again when it is wanted the next time.</summary>
    private void VaultChanged() => _changed = true;

    /// <summary>
    /// The index, read again after a change and after a minute, in which another device may have put something into the
    /// folder. Two that ask at the same time share one reading.
    /// </summary>
    private async Task<VaultIndex> ReadIndex()
    {
        if (_index is { } known && !_changed && (Now() - _indexedAt).Duration() < TimeSpan.FromMinutes(1)) return known;
        if (_reading is null || _reading.IsCompleted || _changed)
        {
            _indexing?.Cancel();
            _indexing = new CancellationTokenSource();
            _changed = false;
            var (vault, stop) = (OpenVault, _indexing.Token);
            _reading = Task.Run(() => VaultIndex.Read(vault, stop), stop);
        }
        var reading = _reading;
        try
        {
            var fresh = await reading;
            if (reading == _reading && IsOpen)
            {
                (_index, _indexedAt) = (fresh, Now());
                Indexed?.Invoke();
            }
            return fresh;
        }
        catch when (reading == _reading)
        {
            _changed = true;
            throw;
        }
    }

    /// <summary>
    /// Read it behind what is on the screen. Nobody waits for this, and nobody hears when it fails: the photos and the
    /// numbers next to the folders stay as they are, and whatever is wrong is said when someone does something.
    /// </summary>
    private async void ReadIndexQuietly()
    {
        try
        {
            await ReadIndex();
        }
        catch (Exception error) when (error is OperationCanceledException or ObscuraException or IOException or UnauthorizedAccessException)
        {
        }
    }

    /// <summary>Nothing of what was shown stays behind when the vault is locked.</summary>
    private void DropPictures()
    {
        _indexing?.Cancel();
        (_index, _reading, _changed) = (null, null, false);
        Indexed = null;
        Screen.Content = null;
        _thumbnails?.Close();
        _thumbnails = null;
    }

    // ── latest photos ────────────────────────────────────────────────────────

    /// <summary>The newest photos over the files at the top of the vault. Without any there is no strip.</summary>
    private Control LatestPhotos()
    {
        var film = new ListBox
        {
            Classes = { "film" },
            SelectionMode = SelectionMode.Multiple,
            ItemsPanel = new FuncTemplate<Panel?>(() => new FilmStrip()),
            ItemTemplate = PhotoTemplate(),
        };
        AutomationProperties.SetName(film, "Latest photos");
        NameTiles(film);
        var section = new StackPanel
        {
            Spacing = 7,
            Margin = new Thickness(0, 0, 0, 14),
            IsVisible = false,
            Children = { new Ends(Ui.Heading("Latest photos"), Ui.Row(HideSwitch(), Ui.Button("View all", ShowPhotos, "link", iconAfter: Icons.Arrow))), film },
        };

        var shown = -1;
        void Fill(bool anew)
        {
            var photos = _index?.Photos ?? [];
            section.IsVisible = photos.Count > 0;
            var fit = Math.Min(photos.Count, FilmStrip.ThatFit(film.Bounds.Width > 0 ? film.Bounds.Width : Screen.Bounds.Width - 52));
            if (fit == shown && !anew) return;
            shown = fit;
            film.IsEnabled = !_settings.HidePhotos;
            film.ItemsSource = _settings.HidePhotos ? Enumerable.Repeat(new object(), fit).ToList() : photos.Take(fit).Cast<object>().ToList();
        }
        film.SizeChanged += (_, _) => Fill(anew: false);
        void Arrived() => Fill(anew: true);
        // In a low window the files need the room more.
        void FitHeight(object? sender, SizeChangedEventArgs? e) => film.Height = Frame.Bounds.Height < 680 ? 120 : 164;
        section.AttachedToVisualTree += (_, _) =>
        {
            Indexed += Arrived;
            Frame.SizeChanged += FitHeight;
        };
        section.DetachedFromVisualTree += (_, _) =>
        {
            Indexed -= Arrived;
            Frame.SizeChanged -= FitHeight;
        };
        FitHeight(null, null);
        Fill(anew: true);
        OnPage(film, item => Open((Row)item));
        return section;
    }

    /// <summary>A photo, or while photos are hidden a tile of the same size that says nothing.</summary>
    private FuncDataTemplate<object> PhotoTemplate() => new((item, _) =>
        item is Row row && Thumbnails is { } source ? new PhotoTile(source, row) : new Border { Classes = { "blank" } }, supportsRecycling: false);

    private static void NameTiles(ListBox list) => list.ContainerPrepared += (_, e) =>
    {
        if (e.Container.DataContext is Row row) AutomationProperties.SetName(e.Container, row.Entry.Name);
    };

    /// <summary>For whoever else looks at this screen. Remembered on this computer, for all vaults.</summary>
    private Button HideSwitch() => Ui.Button(_settings.HidePhotos ? "Show photos" : "Hide photos", async () =>
    {
        _settings.HidePhotos = !_settings.HidePhotos;
        _settings.Save();
        await _again(null);
    }, "link quiet");

    // ── photos ───────────────────────────────────────────────────────────────

    private async void ShowPhotos() => await LoadPhotos();

    private async Task LoadPhotos(double at = 0)
    {
        VaultIndex? index = null;
        if (!await Run("Looking through the vault", async _ => index = await ReadIndex(), Kind.Short)) return;

        var items = new List<object>();
        foreach (var month in index!.Months)
        {
            items.Add(new ListBoxItem
            {
                Content = month.First is { } day ? day.ToString("MMMM yyyy", CultureInfo.InvariantCulture) : "No date",
                Classes = { "month" },
                Focusable = false,
                IsHitTestVisible = false,
            });
            items.AddRange(_settings.HidePhotos ? Enumerable.Repeat(new object(), month.Items.Count) : month.Items);
        }
        var count = index.Months.Sum(month => month.Items.Count);
        BeginLists(ChosenRows);
        if (count == 0)
        {
            ShowLists(Tab.Photos, "", Ui.Head("Photos"), [], Empty("There are no photos in this vault"), _ => 0);
            _again = _ => LoadPhotos();
            return;
        }
        var list = new ListBox
        {
            Classes = { "photos" },
            // To the edges of the page, where nothing cuts off the light around a photo.
            Margin = new Thickness(-26, -8, -26, -20),
            Padding = new Thickness(26, 0, 26, 20),
            ItemsSource = items,
            SelectionMode = SelectionMode.Multiple,
            ItemsPanel = new FuncTemplate<Panel?>(() => new PhotoGrid()),
            ItemTemplate = PhotoTemplate(),
            IsEnabled = !_settings.HidePhotos,
        };
        AutomationProperties.SetName(list, "Photos");
        NameTiles(list);
        OnPage(list, item => Open((Row)item));
        ShowLists(Tab.Photos, "", Ui.Head("Photos", HideSwitch()), [ActionBar(Ui.Count(count, "photo or video", "photos and videos"))], list, _ => 260);
        _again = _ => LoadPhotos(list.Scroll?.Offset.Y ?? 0);
        if (at > 0) list.Loaded += (_, _) => Dispatcher.UIThread.Post(() => list.Scroll!.Offset = new Vector(0, at), DispatcherPriority.Loaded);
    }

    // ── documents ────────────────────────────────────────────────────────────

    private async void ShowDocuments() => await LoadDocuments();

    private async Task LoadDocuments(string? select = null)
    {
        VaultIndex? index = null;
        if (!await Run("Looking through the vault", async _ => index = await ReadIndex(), Kind.Short)) return;
        var rows = index!.Documents;
        BeginLists(ChosenRows);
        if (rows.Count == 0)
        {
            ShowLists(Tab.Documents, "", Ui.Head("Documents"), [], Empty("There are no documents in this vault"), _ => 0);
        }
        else
        {
            var card = ListCard(null, RowList("Documents", rows, showFolder: true, select));
            card.VerticalAlignment = VerticalAlignment.Top;
            ShowLists(Tab.Documents, "", Ui.Head("Documents"), [ActionBar($"{Ui.Count(rows.Count, "file")}, {Ui.Size(rows.Sum(row => row.Entry.Size ?? 0))}")], card, _ => 172);
        }
        _again = LoadDocuments;
    }

    // ── a look at one ────────────────────────────────────────────────────────

    /// <summary>
    /// Show a picture over the whole window, with the others of the same page to the left and right. Decrypted into memory
    /// and nowhere else, and gone when this is closed or the vault is locked.
    /// </summary>
    private void ShowPicture(Row first)
    {
        if (Thumbnails is not { } source) return;
        CloseDialog();
        var among = Neighbours(first);
        var at = Math.Max(0, among.FindIndex(row => row.Path == first.Path));
        var image = new Image { StretchDirection = StretchDirection.DownOnly, Margin = new Thickness(20, 0, 20, 20) };
        var problem = new TextBlock { Classes = { "muted" }, HorizontalAlignment = HorizontalAlignment.Center, VerticalAlignment = VerticalAlignment.Center, MaxWidth = 460 };
        var name = Ui.Heading("");
        Bitmap? shown = null;
        CancellationTokenSource? loading = null;

        async void Look()
        {
            loading?.Cancel();
            var mine = loading = new CancellationTokenSource();
            name.Text = among[at].Entry.Name;
            AutomationProperties.SetName(image, among[at].Entry.Name);
            problem.Text = "";
            // As large as the screen, so that it stays sharp when the window becomes larger.
            var space = Screens.ScreenFromWindow(this)?.Bounds.Size ?? PixelSize.FromSize(ClientSize, RenderScaling);
            Bitmap? picture = null;
            try
            {
                picture = await Task.Run(() => source.Show(among[at], space, mine.Token));
            }
            catch (Exception error)
            {
                if (!mine.IsCancellationRequested) problem.Text = Explain.Error(error);
            }
            if (mine.IsCancellationRequested)
            {
                picture?.Dispose();
                return;
            }
            image.Source = picture;
            shown?.Dispose();
            shown = picture;
        }

        void Step(int by)
        {
            if (at + by < 0 || at + by >= among.Count) return;
            at += by;
            Look();
        }

        void Close()
        {
            _dismissDialog = null;
            loading?.Cancel();
            image.Source = null;
            shown?.Dispose();
            shown = null;
            Overlay.IsVisible = false;
            Overlay.Children.Clear();
            _firstField?.Focus();
        }

        var bar = new Ends(name, Ui.Row(
            Ui.Button("Previous", () => Step(-1), "second", Icons.Back), Ui.Button("Next", () => Step(1), "second", iconAfter: Icons.Next),
            Ui.Button("Save a copy", () =>
            {
                var row = among[at];
                Close();
                SaveCopies([row]);
            }, "second", Icons.Out),
            Ui.Button("Close", Close, "second", Icons.Close))) { Margin = new Thickness(20, 14) };
        var viewer = new Grid { Classes = { "viewer" }, RowDefinitions = new RowDefinitions("Auto,*"), Focusable = true };
        viewer.Children.Add(bar);
        foreach (var control in new Control[] { image, problem })
        {
            Grid.SetRow(control, 1);
            viewer.Children.Add(control);
        }
        viewer.KeyDown += (_, e) =>
        {
            if (e.Key is not (Key.Left or Key.Right)) return;
            e.Handled = true;
            Step(e.Key == Key.Left ? -1 : 1);
        };
        KeyboardNavigation.SetTabNavigation(viewer, KeyboardNavigationMode.Cycle);
        _dismissDialog = Close;
        Overlay.Children.Add(viewer);
        Overlay.IsVisible = true;
        Dispatcher.UIThread.Post(() => viewer.Focus(), DispatcherPriority.Loaded);
        Look();
    }

    /// <summary>The photos next to this one: those of the list it was opened from.</summary>
    private List<Row> Neighbours(Row photo)
    {
        foreach (var list in _lists)
        {
            var rows = list.Items.OfType<Row>().Where(row => VaultIndex.MediumOf(row.Path) == Medium.Photo).ToList();
            // The strip shows only the first of them.
            if (list.Classes.Contains("film") && _index is not null) rows = [.. _index.Photos];
            if (rows.Exists(row => row.Path == photo.Path) && list.SelectedItems!.OfType<Row>().Any(row => row.Path == photo.Path)) return rows;
        }
        return [photo];
    }
}
