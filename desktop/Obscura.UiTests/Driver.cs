using System.Diagnostics;
using System.Reflection;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Headless;
using Avalonia.Input;
using Avalonia.Input.Raw;
using Avalonia.Media;
using Avalonia.Media.Imaging;
using Avalonia.Platform.Storage;
using Avalonia.Threading;
using Avalonia.VisualTree;
using Obscura.Core;
using Obscura.Desktop;

namespace Obscura.UiTests;

/// <summary>The system's file dialogs, answered in advance.</summary>
internal sealed class ReadyAnswers : IPickers
{
    public Queue<string?> Folders { get; } = new();
    public Queue<string[]> Opens { get; } = new();
    public Queue<string?> Saves { get; } = new();
    public string? LastSuggestion { get; private set; }

    /// <summary>Set to keep the next dialogs open until it completes.</summary>
    public TaskCompletionSource? Open { get; set; }

    private async Task<T> Answer<T>(Queue<T> answers)
    {
        if (Open is not null) await Open.Task;
        return answers.Dequeue();
    }

    public Task<string?> Folder(string title) => Answer(Folders);
    public async Task<IReadOnlyList<string>> Files(string title, bool many = true) => await Answer(Opens);

    public Task<string?> SaveAs(string title, string suggestedName)
    {
        LastSuggestion = suggestedName;
        return Answer(Saves);
    }
}

/// <summary>
/// One run of the app, used the way a person uses it: the mouse goes to where a button is and presses there, and text
/// arrives as key presses. A button under a dialog, off the screen or disabled does not react, as in real life.
/// </summary>
internal sealed class Driver : IDisposable
{
    public const string Password = "a long password";
    public static readonly Argon2Profile Fast = new(1024, 1, 1);

    /// <summary>Where screenshots go. Null for none.</summary>
    public static string? Shots { get; set; }

    /// <summary>How large the window is. Null for the size it opens with.</summary>
    public static Size? Size { get; set; }

    public string Home { get; } = Path.Combine(Path.GetTempPath(), $"obscura-ui-{Guid.NewGuid():N}");
    public string VaultFolder => Path.Combine(Home, "vault");
    public ReadyAnswers Pickers { get; } = new();
    public Settings Settings { get; }

    /// <summary>What a second start would find.</summary>
    public Settings SavedSettings => Settings.Load(Path.Combine(Home, "settings.json"));
    public MainWindow Window { get; private set; } = null!;
    public DateTimeOffset Clock { get; set; } = DateTimeOffset.UtcNow;

    private readonly ManualResetEventSlim _go = new(initialState: true);

    /// <summary>While true, work that is under way stands still after its next piece.</summary>
    public bool Hold
    {
        set
        {
            if (value) _go.Reset();
            else _go.Set();
        }
    }

    public Driver()
    {
        Directory.CreateDirectory(VaultFolder);
        Settings = Settings.Load(Path.Combine(Home, "settings.json"));
    }

    /// <summary>Make a vault in the scratch folder and return it open, for a scenario that starts later in the story.</summary>
    public Vault Seed(params (string Path, string Text)[] files)
    {
        var vault = Vault.Create(new FileSystemBackend(VaultFolder), Password, Fast).Vault;
        foreach (var (path, text) in files) vault.WriteFile(path, Enc.Utf8(text));
        return vault;
    }

    /// <summary>The vault as another program sees it.</summary>
    public Vault Outside(string password = Password) => Vault.UnlockWithPassword(new FileSystemBackend(VaultFolder), password)
        ?? throw new Failed($"\"{password}\" does not open the vault");

    public string TextOutside(string path, string password = Password) => Enc.FromUtf8(Outside(password).ReadFile(path));

    public async Task Start(bool withVault = true)
    {
        Window = new MainWindow(withVault ? ["--vault", VaultFolder] : [], Settings) { Pickers = Pickers, Now = () => Clock, PieceDone = _go.Wait };
        if (Size is { } size) (Window.Width, Window.Height) = (size.Width, size.Height);
        Window.Show();
        await Settle();
    }

    public async Task Unlock(string password = Password)
    {
        await Type("Password", password);
        await Press(Key.Enter);
        await Settle();
        if (Find("Add files") is null) throw new Failed($"the vault did not open: {Screen}");
    }

    // ── looking ──────────────────────────────────────────────────────────────

    private IEnumerable<T> All<T>() where T : Control => Window.GetVisualDescendants().OfType<T>().Where(control => control.IsEffectivelyVisible);

    /// <summary>A button by its text. While a dialog is open the ones in it come first, as they do for a person.</summary>
    public Button? Find(string text) => Window.FindControl<Panel>("Overlay")!.GetVisualDescendants().OfType<Button>()
        .Concat(All<Button>()).FirstOrDefault(button => button.Content as string == text);

    /// <summary>Everything that can be read on the screen.</summary>
    public string Screen => string.Join(" | ", All<TextBlock>().Select(block => block.Text).Where(text => !string.IsNullOrWhiteSpace(text)));

    public bool Shows(string text) => Screen.Contains(text);

    public string Notice => Window.FindControl<Border>("Notice")!.IsVisible ? Window.FindControl<TextBlock>("NoticeText")!.Text ?? "" : "";

    /// <summary>What an open "i" bubble says. It is a window of its own.</summary>
    public string PopupText => string.Join(" | ", All<Button>().Select(button => button.Flyout).OfType<Flyout>().Where(flyout => flyout.IsOpen)
        .SelectMany(flyout => ((Visual)flyout.Content!).GetVisualDescendants().OfType<TextBlock>()).Select(block => block.Text));

    public string Status => Window.FindControl<TextBlock>("StatusText")!.Text ?? "";

    /// <summary>The lists of the page, without the strip of photos over them.</summary>
    private IEnumerable<ListBox> Lists => All<ListBox>().Where(list => !list.Classes.Contains("film"));

    private static string NameOf(object? item) => item switch
    {
        MainWindow.Row row => row.Entry.Name + (row.Entry.IsDirectory ? "/" : ""),
        TrashItem trashed => trashed.OriginalPath ?? "?",
        ListBoxItem heading => $"[{heading.Content}]",
        _ => "?",
    };

    public string Rows => string.Join(" | ", Lists.SelectMany(list => list.Items).Select(NameOf));

    /// <summary>The photos in the strip over the files. Null when there is no strip.</summary>
    public string? Latest => All<ListBox>().FirstOrDefault(list => list.Classes.Contains("film")) is { } film ? string.Join(" | ", film.Items.Select(NameOf)) : null;

    /// <summary>The photos that exist as controls, wherever they are on the page.</summary>
    public IReadOnlyList<PhotoTile> Tiles => [.. Window.GetVisualDescendants().OfType<PhotoTile>()];

    /// <summary>The numbers next to the folders.</summary>
    public string Counts => string.Join(" | ", All<ListBoxItem>().Where(line => line.DataContext is MainWindow.Row { Entry.IsDirectory: true })
        .Select(line => string.Join(" ", line.GetVisualDescendants().OfType<TextBlock>().Select(block => block.Text).Where(text => !string.IsNullOrEmpty(text) && text != "▸"))));

    /// <summary>Wait until each photo on the screen has its picture, or the sign that says there is none.</summary>
    public Task Pictures() => Until(() => Tiles.Count > 0 && Tiles.All(tile => tile.HasPicture || tile.HasSign), "the pictures");

    /// <summary>What the viewer shows, or null when it is closed.</summary>
    public Image? Viewed => Window.FindControl<Panel>("Overlay")! is { IsVisible: true } overlay
        ? overlay.GetVisualDescendants().OfType<Image>().FirstOrDefault(image => image.Source is not null)
        : null;

    public TextBox Box(string placeholder) =>
        All<TextBox>().FirstOrDefault(box => box.PlaceholderText == placeholder) ?? throw new Failed($"no box \"{placeholder}\" on: {Screen}");

    public bool HasBox(string placeholder) => All<TextBox>().Any(box => box.PlaceholderText == placeholder);

    public IEnumerable<string> Buttons => All<Button>().Select(button => button.Content as string ?? "?");

    public bool IsBusy => Window.IsBusy;

    /// <summary>How far the bar is, from 0 to 1.</summary>
    public double Progress => Window.FindControl<ProgressBar>("Bar")! is { IsVisible: true } bar ? bar.Value / 100 : 0;

    // ── doing ────────────────────────────────────────────────────────────────

    /// <summary>Wait until the app has nothing left to do.</summary>
    public async Task Settle()
    {
        var watch = Stopwatch.StartNew();
        do
        {
            await Task.Delay(20);
            Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
            if (watch.Elapsed > TimeSpan.FromSeconds(30)) throw new Failed($"still busy after half a minute: {Status}");
        }
        while (Window.IsBusy);
        await Task.Delay(30);
        Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
    }

    public async Task Until(Func<bool> condition, string what)
    {
        var watch = Stopwatch.StartNew();
        while (!condition())
        {
            if (watch.Elapsed > TimeSpan.FromSeconds(30)) throw new Failed($"waited in vain for: {what}. Screen: {Screen}");
            await Task.Delay(10);
        }
    }

    private Point CentreOf(Control control)
    {
        control.BringIntoView();
        Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
        return control.TranslatePoint(new Point(control.Bounds.Width / 2, control.Bounds.Height / 2), Window)
            ?? throw new Failed("a control that is not in the window");
    }

    private void ClickAt(Point at, RawInputModifiers modifiers = RawInputModifiers.None)
    {
        Window.MouseMove(at, modifiers);
        Window.MouseDown(at, MouseButton.Left, modifiers);
        Window.MouseUp(at, MouseButton.Left, modifiers);
    }

    /// <summary>Click a button and wait for what it does.</summary>
    public async Task Click(string text)
    {
        ClickNow(text);
        await Settle();
    }

    /// <summary>Click a button and go on at once.</summary>
    public void ClickNow(string text, bool evenIfOff = false)
    {
        var button = Find(text) ?? throw new Failed($"no button \"{text}\" on: {string.Join(" | ", All<Button>().Select(b => b.Content))}");
        if (!button.IsEffectivelyEnabled && !evenIfOff) throw new Failed($"the button \"{text}\" is off");
        ClickAt(CentreOf(button));
    }

    public async Task Choose(string list, string text)
    {
        var box = All<ComboBox>().First(box => AutomationProperties.GetName(box) == list);
        CentreOf(box);
        box.SelectedIndex = box.Items.ToList().FindIndex(item => item as string == text);
        await Settle();
    }

    /// <summary>Pick one of several options.</summary>
    public async Task Pick(string text)
    {
        ClickAt(CentreOf(All<RadioButton>().First(button => button.Content as string == text)));
        await Settle();
    }

    public async Task Tick(string text)
    {
        ClickAt(CentreOf(All<CheckBox>().First(box => box.Content as string == text)));
        await Task.Delay(1);
    }

    /// <summary>The longest time the window did not react while <paramref name="act"/> ran, in milliseconds.</summary>
    public async Task<long> LongestFreeze(Func<Task> act)
    {
        var longest = 0L;
        var last = Stopwatch.StartNew();
        var pulse = new DispatcherTimer(TimeSpan.FromMilliseconds(10), DispatcherPriority.Send, (_, _) =>
        {
            longest = Math.Max(longest, last.ElapsedMilliseconds);
            last.Restart();
        });
        pulse.Start();
        await act();
        await Task.Delay(50);
        pulse.Stop();
        return longest;
    }

    public async Task Type(string placeholder, string text)
    {
        var box = Box(placeholder);
        ClickAt(CentreOf(box));
        box.SelectAll();
        if (text.Length == 0) box.Text = "";
        else Window.KeyTextInput(text);
        await Task.Delay(1);
        if (box.Text != text) throw new Failed($"typed \"{text}\" into \"{placeholder}\" and it holds \"{box.Text}\"");
    }

    public async Task Press(Key key, RawInputModifiers modifiers = RawInputModifiers.None)
    {
        PressNow(key, modifiers);
        await Settle();
    }

    public void PressNow(Key key, RawInputModifiers modifiers = RawInputModifiers.None)
    {
        Window.KeyPress(key, modifiers, PhysicalKey.None, null);
        Window.KeyRelease(key, modifiers, PhysicalKey.None, null);
    }

    private ListBoxItem RowOf(string name) => RowIn(Lists, name);

    private ListBoxItem RowIn(IEnumerable<ListBox> lists, string name)
    {
        foreach (var list in lists)
        {
            var index = list.Items.ToList().FindIndex(item => item is MainWindow.Row row ? row.Entry.Name == name : (item as TrashItem)?.OriginalPath == name);
            if (index < 0) continue;
            list.ScrollIntoView(index);
            Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
            return (ListBoxItem)list.ContainerFromIndex(index)!;
        }
        throw new Failed($"no \"{name}\" in: {Rows}");
    }

    /// <summary>Click the round mark on a line, which adds it to what is chosen or takes it out.</summary>
    public async Task Mark(string name) => await Mark(RowOf(name));

    public async Task MarkPhoto(string name) => await Mark(PhotoOf(name));

    private async Task Mark(ListBoxItem line)
    {
        ClickAt(CentreOf(line.GetVisualDescendants().OfType<Tick>().Single()));
        await Settle();
    }

    /// <summary>What is chosen, in all lists of the page.</summary>
    public string Chosen => string.Join(" | ", All<ListBox>().SelectMany(list => list.SelectedItems!.Cast<object>()).Select(NameOf));

    /// <summary>Open the menu of a line with its dots, or with the right button, and choose something in it. Null leaves it open.</summary>
    public async Task Menu(string name, string? choice, bool byDots = false)
    {
        var line = RowOf(name);
        if (byDots)
        {
            ClickAt(CentreOf(line.GetVisualDescendants().OfType<Button>().Single(button => button.Classes.Contains("dots"))));
        }
        else
        {
            var at = CentreOf(line);
            Window.MouseMove(at, RawInputModifiers.None);
            Window.MouseDown(at, MouseButton.Right, RawInputModifiers.None);
            Window.MouseUp(at, MouseButton.Right, RawInputModifiers.None);
        }
        await Pick(choice, line);
    }

    /// <summary>The key for menus, on the line that has the cursor.</summary>
    public async Task MenuByKey(string choice)
    {
        var line = (ListBoxItem)Window.FocusManager!.GetFocusedElement()!;
        PressNow(Key.Apps);
        await Pick(choice, line);
    }

    /// <summary>A menu is a window of its own, over the line it belongs to.</summary>
    private async Task Pick(string? choice, ListBoxItem line)
    {
        await Task.Delay(30);
        Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
        if (choice is null) return;
        var item = OpenMenu.FirstOrDefault(item => item.Header as string == choice)
            ?? throw new Failed($"no \"{choice}\" in the menu of {(line.DataContext as MainWindow.Row)?.Entry.Name}: {string.Join(" | ", OpenMenu.Select(item => item.Header))}");
        var root = TopLevel.GetTopLevel(item)!;
        var at = item.TranslatePoint(new Point(item.Bounds.Width / 2, item.Bounds.Height / 2), root)!.Value;
        root.MouseMove(at, RawInputModifiers.None);
        root.MouseDown(at, MouseButton.Left, RawInputModifiers.None);
        root.MouseUp(at, MouseButton.Left, RawInputModifiers.None);
        await Settle();
    }

    private IEnumerable<MenuItem> OpenMenu => Window.OpenMenu is { IsOpen: true } menu ? menu.Items.OfType<MenuItem>() : [];

    public bool HasMenu => OpenMenu.Any();

    /// <summary>A photo in the strip.</summary>
    private ListBoxItem PhotoOf(string name) => RowIn(All<ListBox>().Where(list => list.Classes.Contains("film")), name);

    public async Task SelectPhoto(string name, bool add = false)
    {
        ClickAt(CentreOf(PhotoOf(name)), add ? RawInputModifiers.Control : RawInputModifiers.None);
        await Settle();
    }

    public async Task OpenPhoto(string name)
    {
        var at = CentreOf(PhotoOf(name));
        ClickAt(at);
        ClickAt(at);
        await Settle();
    }

    public async Task Select(string name, bool add = false)
    {
        ClickAt(CentreOf(RowOf(name)), add ? RawInputModifiers.Control : RawInputModifiers.None);
        await Settle();
    }

    public async Task DoubleClick(string name)
    {
        var at = CentreOf(RowOf(name));
        ClickAt(at);
        ClickAt(at);
        await Settle();
    }

    /// <summary>Turn the mouse wheel over the middle of the window.</summary>
    public void Wheel(double by)
    {
        Window.MouseWheel(new Point(Window.Bounds.Width / 2, Window.Bounds.Height / 2), new Vector(0, by));
        Dispatcher.UIThread.RunJobs(DispatcherPriority.Background);
    }

    /// <summary>Drop files and folders on the middle of the window.</summary>
    public async Task Drop(params string[] paths)
    {
        // The framework has these for its own dialogs and no public way to make one.
        var types = typeof(IStorageItem).Assembly;
        IStorageItem Item(string path)
        {
            var folder = Directory.Exists(path);
            var type = types.GetType($"Avalonia.Platform.Storage.FileIO.{(folder ? "BclStorageFolder" : "BclStorageFile")}", throwOnError: true)!;
            object info = folder ? new DirectoryInfo(path) : new FileInfo(path);
            return (IStorageItem)Activator.CreateInstance(type, BindingFlags.Instance | BindingFlags.Public | BindingFlags.NonPublic, null, [info], null)!;
        }
        var data = new DataTransfer();
        foreach (var path in paths) data.Add(DataTransferItem.CreateFile(Item(path)));
        var middle = new Point(Window.Bounds.Width / 2, Window.Bounds.Height / 2);
        Window.DragDrop(middle, RawDragEventType.DragEnter, data, DragDropEffects.Copy);
        Window.DragDrop(middle, RawDragEventType.DragOver, data, DragDropEffects.Copy);
        Window.DragDrop(middle, RawDragEventType.Drop, data, DragDropEffects.Copy);
        await Settle();
    }

    /// <summary>A file on the disk outside the vault.</summary>
    public string Disk(string name, string text = "")
    {
        var path = Path.Combine(Home, "disk", name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        if (!File.Exists(path)) File.WriteAllText(path, text);
        return path;
    }

    public async Task Shot(string name)
    {
        if (Shots is null || Window is null) return;
        // Let the cross-fade finish.
        await Task.Delay(350);
        Directory.CreateDirectory(Shots);
        Window.CaptureRenderedFrame()?.Save(Path.Combine(Shots, $"{name}.png"), PngBitmapEncoderOptions.Default);
    }

    public void Dispose()
    {
        Hold = false;
        // Closing asks questions when something is unfinished. A test that failed there still has to end.
        if (Window is not null) typeof(MainWindow).GetField("_closeAnyway", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(Window, true);
        Window?.Close();
        foreach (var file in new DirectoryInfo(Home).EnumerateFiles("*", SearchOption.AllDirectories)) file.Attributes = FileAttributes.Normal;
        Directory.Delete(Home, recursive: true);
    }
}

/// <summary>Something on the screen is not what it should be.</summary>
internal sealed class Failed(string message) : Exception(message);
