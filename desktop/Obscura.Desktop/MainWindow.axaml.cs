using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Input;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Threading;
using Avalonia.VisualTree;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>
/// The desktop shell: what every screen shares.
///
/// Screens are built in code rather than as separate XAML views. That is a deliberate trade for an app this size: the
/// flow is legible from top to bottom, and there is no binding layer to go wrong between a view model and a control
/// that only ever shows one thing. Each screen has a file of its own.
///
/// Everything that can fail goes through <see cref="Run"/>. An exception that leaves an <c>async void</c> handler
/// ends the process, and for a long time a file that was open in another program did exactly that.
/// </summary>
public partial class MainWindow : Window
{
    private readonly VaultSession _session = new();
    private readonly Settings _settings;

    internal IPickers Pickers { get; set; }
    internal Func<DateTimeOffset> Now { get; set; } = () => DateTimeOffset.UtcNow;

    /// <summary>Called on the working thread after each piece of a file. A test can hold the work still here.</summary>
    internal Action? PieceDone { get; set; }

    public MainWindow() : this([], Settings.Load(Settings.DefaultFile)) { }

    internal MainWindow(IReadOnlyList<string> args, Settings settings)
    {
        // InitializeComponent, not AvaloniaXamlLoader.Load. The loader inflates the XAML but does
        // not bind the `x:Name` fields, so every named control was still null and the first line
        // touching one threw before the window ever appeared.
        InitializeComponent();
        _settings = settings;
        Pickers = new SystemPickers(this);

        AddToNav("Files", Icons.Files, Tab.Files, () => ShowFiles(_folder));
        AddToNav("Photos", Icons.Photo, Tab.Photos, ShowPhotos);
        AddToNav("Documents", Icons.Document, Tab.Documents, ShowDocuments);
        AddToNav("Trash", Icons.Trash, Tab.Trash, ShowTrash);
        AddToNav("Settings", Icons.Settings, Tab.Settings, ShowSettings);
        // Not another way to look at the files.
        Nav.Children[^1].Margin = new Thickness(0, 24, 0, 0);
        LockButton.Click += (_, _) => LockNow();
        Below.SizeChanged += (_, _) => FadeOverNotice();
        NoticeClose.Content = Ui.Icon(Icons.Close, 18);
        CancelButton.Click += (_, _) => _running?.Cancel();
        NoticeClose.Click += (_, _) => HideNotice();
        NoticeAction.Click += (_, _) =>
        {
            var act = _noticeAct;
            HideNotice();
            act?.Invoke();
        };
        AddHandler(KeyDownEvent, OnAnyKey, RoutingStrategies.Tunnel, handledEventsToo: true);
        AddHandler(TextInputEvent, (_, e) => e.Handled |= IsBlocked(e.Source), RoutingStrategies.Tunnel);
        AddHandler(PointerMovedEvent, (_, _) => _lastActivity = Now(), RoutingStrategies.Tunnel, handledEventsToo: true);
        AddHandler(PointerPressedEvent, (_, _) => _lastActivity = Now(), RoutingStrategies.Tunnel, handledEventsToo: true);
        SetUpDrop();

        // The last line of defence, for whatever is thrown outside of Run. The window stays, and says so.
        Dispatcher.UIThread.UnhandledException += OnUnhandled;
        var idle = new DispatcherTimer(TimeSpan.FromSeconds(5), DispatcherPriority.Background, (_, _) => LockIfIdle());
        idle.Start();
        Closed += (_, _) =>
        {
            idle.Stop();
            Dispatcher.UIThread.UnhandledException -= OnUnhandled;
            _session.Lock();
            DropPictures();
            _running?.Cancel();
        };
        Opened += (_, _) =>
        {
            SystemLock.Watch(this, LockWithComputer);
            TitleBar.Color(this);

            // `--vault <folder>` opens straight to unlock, which is what makes a shortcut per vault possible.
            // Without it the app goes back to the folder it had last time.
            var flag = args.ToList().IndexOf("--vault");
            var folder = flag >= 0 && flag + 1 < args.Count ? args[flag + 1] : settings.LastFolder;
            if (folder is null) ShowFolder();
            else OpenFolder(folder);
        };
    }

    private void OnUnhandled(object? sender, DispatcherUnhandledExceptionEventArgs e)
    {
        e.Handled = true;
        Notify(Explain.Error(e.Exception), bad: true);
    }

    // ── the frame ────────────────────────────────────────────────────────────

    /// <summary>The lock over a closed vault, and next to the phrase. The one in the menu is for an open vault.</summary>
    private readonly LockMark _mark = new() { HorizontalAlignment = HorizontalAlignment.Center };

    private void SetLock(LockState state) => SideLock.State = _mark.State = state;

    private bool IsOpen => _session.Vault is not null;

    /// <summary>What the vault is called: like its folder. A whole drive has no name but its letter.</summary>
    private string VaultName => Path.GetFileName(Path.TrimEndingDirectorySeparator(_session.FolderPath)) is { Length: > 0 } name ? name : _session.FolderPath;

    /// <summary>The pages. <see cref="Closed"/> is everything before the vault is open, and <see cref="Phrase"/> has no menu either.</summary>
    private enum Tab { Closed, Phrase, Files, Photos, Documents, Trash, Settings }

    private Tab _tab;
    private string _page = "";

    private void AddToNav(string text, Geometry icon, Tab target, Action open)
    {
        // Not in the middle of something: the screen it would leave is the one that tells how that went.
        var button = Ui.Button(text, () =>
        {
            if (_running is null) open();
        }, "nav", icon);
        ((StackPanel)button.Content!).Spacing = 14;
        button.Tag = target;
        Nav.Children.Add(button);
    }

    /// <summary>
    /// Put a page in the window. Another page fades in and its panels come up. The same one again, after something on it
    /// has changed, is simply there: a page that flashes with every file that is renamed is worse than one that does not
    /// move at all. <paramref name="page"/> tells apart what is not told apart by the tab.
    /// </summary>
    private void Show(Control content, Tab tab, string page = "")
    {
        var isNew = tab != _tab || page != _page || Screen.Content is null;
        (_tab, _page) = (tab, page);
        Side.IsVisible = tab > Tab.Phrase;
        Grid.SetRowSpan(Screen, 1);
        FadeOverNotice();
        PoolBehindLock.IsVisible = tab == Tab.Closed;
        foreach (var button in Nav.Children) button.Classes.Set("current", Equals(button.Tag, tab));
        SetLock(IsOpen ? LockState.Unlocked : LockState.Locked);

        _firstField = null;
        var moves = isNew && Motion.IsWanted;
        Screen.Classes.Set("moves", false);
        Screen.Opacity = moves ? 0 : 1;
        Screen.Content = content;
        if (!moves) return;
        content.Loaded += (_, _) =>
        {
            Screen.Classes.Set("moves", true);
            Screen.Opacity = 1;
            Motion.Enter(content);
        };
    }

    /// <summary>A page that goes on under a notice fades out over it.</summary>
    private void FadeOverNotice() => Fade.IsVisible = Below.Bounds.Height > 0 && Grid.GetRowSpan(Screen) == 1;

    /// <summary>What there is while the vault is closed: the lock, large, and one card under it.</summary>
    private ScrollViewer UnderLock(params Control[] rows)
    {
        const double Above = 20, Gaps = 6 + 6, Name = 42, BeforeCard = 16;
        var card = Ui.Panel(rows);
        card.Margin = new Thickness(0, BeforeCard, 0, 0);
        var page = Ui.Scrolling(new StackPanel
        {
            MaxWidth = 500,
            Spacing = 6,
            Margin = new Thickness(26, Above, 26, RoomForNotice),
            VerticalAlignment = VerticalAlignment.Center,
            Children = { _mark.Free(), new TextBlock { Text = "OBSCURA", Classes = { "wordmark" }, FontSize = 32, LetterSpacing = 6.4, Padding = new Thickness(6.4, 0, 0, 0) }, card },
        });
        const double Smallest = 72;
        // As large as there is room for it over the card, so that the button is not the thing that has to give way.
        void Fit()
        {
            var height = Frame.Bounds.Height;
            var left = (height - Above - Gaps - Name - BeforeCard - card.Bounds.Height - RoomForNotice) / LockMark.HeightToWidth;
            _mark.Width = Math.Clamp(left, Smallest, Math.Max(Smallest, height * 0.21));
            // With room for a notice under the card the page keeps the whole window. Otherwise the lock would move whenever
            // it has to work, because all of this stands in the middle.
            Grid.SetRowSpan(Screen, left >= Smallest ? 2 : 1);
            FadeOverNotice();
        }
        page.SizeChanged += (_, _) => Fit();
        card.SizeChanged += (_, _) => Fit();
        return page;
    }

    /// <summary>Under a page that has the whole window. A notice of two lines fits in there.</summary>
    private const double RoomForNotice = 86;

    private Control? _firstField;

    /// <summary>Put the cursor where the person will type, now or when the window takes input again.</summary>
    private void FocusFirst(Control field)
    {
        _firstField = field;
        Dispatcher.UIThread.Post(() => field.Focus(), DispatcherPriority.Loaded);
    }

    private void Notify(string text, bool bad = false, string? action = null, Action? act = null)
    {
        NoticeText.Text = text;
        Notice.Classes.Set("bad", bad);
        NoticeSign.Children.Clear();
        if (bad) NoticeSign.Children.Add(new Panel { [TextElement.ForegroundProperty] = new SolidColorBrush(Palette.Danger), Children = { Ui.Icon(Icons.Warning) } });
        NoticeSign.IsVisible = bad;
        NoticeAction.IsVisible = act is not null;
        NoticeAction.Content = new TextBlock { Text = action, TextDecorations = TextDecorations.Underline };
        AutomationProperties.SetName(NoticeAction, action);
        _noticeAct = act;
        Notice.IsVisible = true;
    }

    private Action? _noticeAct;

    private void HideNotice()
    {
        Notice.IsVisible = false;
        _noticeAct = null;
    }

    // ── one thing at a time ──────────────────────────────────────────────────

    /// <summary>An operation that is under way: how far it is, and how to stop it.</summary>
    private sealed class Running(Kind kind, Action? pieceDone)
    {
        public Kind Kind => kind;
        private readonly CancellationTokenSource _cancel = new();
        private readonly TaskCompletionSource _ended = new();
        public CancellationToken Token => _cancel.Token;
        public Task Ended => _ended.Task;
        public void Cancel() => _cancel.Cancel();
        public void End() => _ended.TrySetResult();

        /// <summary>Set from any thread. The window looks at it ten times a second.</summary>
        public volatile string? Doing;
        private long _done;
        private long _total;
        public void Expect(long total) => Interlocked.Exchange(ref _total, total);

        public void Advance(long by)
        {
            Interlocked.Add(ref _done, by);
            pieceDone?.Invoke();
        }

        public double? Fraction => Interlocked.Read(ref _total) is > 0 and var total ? Math.Min(1, (double)Interlocked.Read(ref _done) / total) : null;
    }

    private Running? _running;

    internal bool IsBusy => _running is not null;

    private enum Kind
    {
        /// <summary>Can take minutes, so it can be cancelled.</summary>
        Long,

        /// <summary>Over in a moment, or not safe to stop halfway.</summary>
        Short,

        /// <summary>Waits for a system dialog. Nothing is being worked on.</summary>
        Dialog,
    }

    /// <summary>
    /// Run something that takes time or can fail, one at a time.
    ///
    /// While it runs the screen does not take clicks, the window shows what is going on, and Cancel stops it. When
    /// it fails the window says why and is usable again. True when it went through.
    /// </summary>
    private async Task<bool> Run(string doing, Func<Running, Task> work, Kind kind = Kind.Long)
    {
        // Something that was told to stop, by Lock or by Cancel, may need a moment to notice.
        if (_running is { Token.IsCancellationRequested: true } stopping) await stopping.Ended;
        if (_running is not null) return false;

        var running = _running = new Running(kind, PieceDone) { Doing = doing };
        HideNotice();
        var state = SideLock.State;
        var focused = FocusManager?.GetFocusedElement();
        // No clicks from here on. It turns grey, and says what is going on, only when it takes a while: a folder opens
        // in a few milliseconds, and the whole window flashing each time is worse than nothing.
        Screen.IsHitTestVisible = false;
        CancelButton.IsVisible = kind == Kind.Long;
        void Tell()
        {
            JobText.Text = running.Doing;
            Bar.IsVisible = running.Fraction is not null;
            Bar.Value = (running.Fraction ?? 0) * 100;
        }
        Tell();
        if (kind != Kind.Dialog) SetLock(LockState.Working);
        var takesLonger = DispatcherTimer.RunOnce(() =>
        {
            Screen.IsEnabled = Nav.IsEnabled = false;
            Job.IsVisible = kind != Kind.Dialog;
        }, TimeSpan.FromMilliseconds(250));
        var watch = new DispatcherTimer(TimeSpan.FromMilliseconds(100), DispatcherPriority.Background, (_, _) => Tell());
        watch.Start();

        void Restore()
        {
            watch.Stop();
            takesLonger.Dispose();
            _running = null;
            _lastActivity = Now();
            Job.IsVisible = false;
            Screen.IsEnabled = Screen.IsHitTestVisible = Nav.IsEnabled = true;
            // Disabling the screen took the focus away. Without this the keyboard is dead after every operation.
            (focused is Control { IsEffectivelyVisible: true } control ? control : _firstField)?.Focus();
            running.End();
        }

        try
        {
            await work(running);
            // Locked while a system dialog was open. Its answer comes too late.
            var tooLate = kind == Kind.Dialog && running.Token.IsCancellationRequested;
            SetLock(IsOpen ? LockState.Unlocked : state);
            Restore();
            LockIfAsked();
            return !tooLate;
        }
        catch (Exception error)
        {
            SetLock(IsOpen ? LockState.Unlocked : LockState.Locked);
            Restore();
            Fail(error);
            LockIfAsked();
            return false;
        }
    }

    /// <summary>
    /// Ask where to put something that leaves the vault, or null.
    ///
    /// Not into the vault's own folder. That is often one a sync service uploads, and what is saved there would go
    /// along in the clear: a phrase, a photo, the whole export.
    /// </summary>
    private async Task<string?> AskWhere(Func<Task<string?>> dialog)
    {
        string? target = null;
        var answered = await Run("Choosing where to save", async _ =>
        {
            target = await dialog();
            if (target is not null && Outgoing.IsInside(target, _session.FolderPath))
            {
                throw new ObscuraException("That is inside the vault's own folder. What is saved there is not encrypted, and it goes wherever the vault goes. Choose another place.");
            }
        }, Kind.Dialog);
        return answered ? target : null;
    }

    private void Fail(Exception error)
    {
        switch (error)
        {
            case VaultLockedException or OperationCanceledException when !IsOpen:
                Notify("The vault was locked. What was not finished by then was not stored.", bad: true);
                break;
            case OperationCanceledException:
                Notify("Stopped. What was finished before that is kept.");
                break;
            case StorageGoneException or ManifestMissingException when IsOpen:
                // Nothing in this vault can work now, and leaving its files on the screen would suggest otherwise.
                LockNow(error.Message, bad: true);
                break;
            default:
                Notify(Explain.Error(error), bad: true);
                break;
        }
    }

    // ── locking ──────────────────────────────────────────────────────────────

    private DateTimeOffset _lastActivity = DateTimeOffset.UtcNow;

    /// <summary>Copying 24 words onto paper takes a while, and nobody touches the mouse meanwhile.</summary>
    private const int MinutesForThePhrase = 15;

    private string? _lockWhenDone;

    /// <summary>
    /// Something is being worked on, so locking would cut it off. A file dialog or a question that waits for an answer
    /// is not work: whoever walked away from it left the vault open.
    /// </summary>
    private bool IsWorking => _running is { Kind: not Kind.Dialog } && _dismissDialog is null;

    /// <summary>
    /// Lock after a while without a key or a mouse move.
    ///
    /// By the clock on the wall, because the one that counts running time stands still while a laptop sleeps. Not while
    /// something is running: cutting off a long export because nobody touched the mouse helps no one.
    /// </summary>
    internal void LockIfIdle()
    {
        var minutes = _settings.AutoLockMinutes;
        if (!IsOpen || IsWorking || minutes == 0) return;
        if (_phrase is not null) minutes = Math.Max(minutes, MinutesForThePhrase);
        if ((Now() - _lastActivity).Duration() < TimeSpan.FromMinutes(minutes)) return;
        LockNow($"Locked after {Ui.Count(minutes, "minute")} without use.");
    }

    /// <summary>The computer is being locked or put to sleep. What is under way gets to its end first.</summary>
    internal void LockWithComputer()
    {
        const string Why = "The computer was locked, so the vault is too.";
        if (IsWorking) _lockWhenDone = Why;
        else LockNow(Why);
    }

    private void LockIfAsked()
    {
        if (_lockWhenDone is not { } why) return;
        // After the screen that follows the work, which tells how it went.
        Dispatcher.UIThread.Post(() =>
        {
            if (_lockWhenDone is null || IsWorking) return;
            _lockWhenDone = null;
            LockNow(Notice.IsVisible ? $"{NoticeText.Text} {why}" : why);
        }, DispatcherPriority.Background);
    }

    private void LockNow(string? why = null, bool bad = false)
    {
        if (!IsOpen) return;
        // The key goes first. Whatever is still running finds out at its next step and stores nothing.
        _session.Lock();
        _running?.Cancel();
        _lockWhenDone = null;
        _phrase = null;
        _folder = "";
        CloseDialog();
        OpenMenu?.Hide();
        // And every picture before anything says that the vault is locked.
        DropPictures();
        HideNotice();
        ShowUnlock();
        if (why is not null) Notify(why, bad);
    }

    // ── dialogs ──────────────────────────────────────────────────────────────

    private Action? _dismissDialog;

    /// <summary>
    /// Show a card over the window until <paramref name="build"/>'s callback is called. Escape gives null. In the
    /// window and not a window of its own, so that it cannot end up behind this one.
    /// </summary>
    private Task<T?> Dialog<T>(Func<Action<T?>, (Control Content, Control Focus)> build)
    {
        CloseDialog();
        var result = new TaskCompletionSource<T?>();
        void Finish(T? value)
        {
            if (!result.TrySetResult(value)) return;
            _dismissDialog = null;
            Overlay.IsVisible = false;
            Overlay.Children.Clear();
        }
        _dismissDialog = () => Finish(default);

        var (content, focus) = build(Finish);
        var card = Ui.Panel(content);
        card.Classes.Add("dialog");
        card.MinWidth = 400;
        card.MaxWidth = 560;
        card.Margin = new Thickness(28);
        card.HorizontalAlignment = HorizontalAlignment.Center;
        card.VerticalAlignment = VerticalAlignment.Center;
        // Tab stays inside. The screen behind is still there and would answer to the keyboard.
        KeyboardNavigation.SetTabNavigation(card, KeyboardNavigationMode.Cycle);
        Overlay.Children.Add(card);
        Overlay.IsVisible = true;
        Dispatcher.UIThread.Post(() => focus.Focus(), DispatcherPriority.Loaded);
        return result.Task;
    }

    private void CloseDialog() => _dismissDialog?.Invoke();

    private static StackPanel DialogBody(string title, params Control?[] rows)
    {
        var body = new StackPanel { Spacing = 14 };
        body.Children.Add(Ui.Heading(title));
        foreach (var row in rows.OfType<Control>()) body.Children.Add(row);
        return body;
    }

    /// <summary>Ask a question with a few answers. Gives the index of the answer, or -1. The first one is the safe one.</summary>
    private async Task<int> Ask(string title, string text, params string[] answers)
    {
        var chosen = await Dialog<int?>(finish =>
        {
            var buttons = answers.Select((answer, i) => Ui.Button(answer, () => finish(i), i == 0 ? "" : "second")).ToArray();
            return (DialogBody(title, Ui.Muted(text), Ui.Row(buttons)), buttons[0]);
        });
        return chosen ?? -1;
    }

    /// <summary>
    /// Ask for a name. <paramref name="accept"/> does the work and returns null, or what is wrong with the name, which
    /// is shown while the box stays open with everything that was typed.
    /// </summary>
    private Task<bool?> AskName(string title, string initial, string ok, Func<string, Task<string?>> accept, int select = -1) =>
        Dialog<bool?>(finish =>
        {
            var box = Ui.Box("Name");
            box.Text = initial;
            box.SelectionStart = 0;
            box.SelectionEnd = select < 0 ? initial.Length : select;
            var problem = Ui.Problem();
            var busy = false;
            async void Accept()
            {
                var name = (box.Text ?? "").Trim();
                if (busy || name.Length == 0) return;
                busy = true;
                try
                {
                    problem.Say(await accept(name));
                    if (!problem.IsVisible) finish(true);
                }
                catch (Exception error)
                {
                    if (error is VaultLockedException or StorageGoneException or ManifestMissingException) finish(null);
                    problem.Say(Explain.Error(error));
                }
                finally
                {
                    busy = false;
                }
            }
            box.OnEnter(Accept);
            return (DialogBody(title, Ui.Field(box), problem, Ui.Row(Ui.Button(ok, Accept), Ui.Button("Cancel", () => finish(null), "second"))), box);
        });

    /// <summary>The keyboard's side of a screen that takes no clicks.</summary>
    private bool IsBlocked(object? source) => _running is not null && _dismissDialog is null && source is Visual visual && Screen.IsVisualAncestorOf(visual);

    private void OnAnyKey(object? sender, KeyEventArgs e)
    {
        _lastActivity = Now();
        if (IsBlocked(e.Source))
        {
            e.Handled = true;
        }
        else if (_dismissDialog is not null)
        {
            if (e.Key != Key.Escape) return;
            e.Handled = true;
            CloseDialog();
        }
        else if (_tab is Tab.Files or Tab.Photos or Tab.Documents && _running is null)
        {
            OnFilesKey(e);
        }
    }

    // ── closing ──────────────────────────────────────────────────────────────

    private bool _closeAnyway;

    /// <summary>
    /// Closing in the middle of a write is safe for the vault, but the person should know what is lost. Closing before
    /// the recovery phrase is confirmed can leave a vault with no second way in, so that is asked about too.
    /// </summary>
    protected override void OnClosing(WindowClosingEventArgs e)
    {
        base.OnClosing(e);
        if (_closeAnyway || e.CloseReason is WindowCloseReason.OSShutdown or WindowCloseReason.ApplicationShutdown) return;
        if (_phrase is not { Replaces: false } && !IsWorking) return;
        e.Cancel = true;
        ConfirmClose();
    }

    private async void ConfirmClose()
    {
        var answer = !IsWorking
            ? await Ask("Close before the phrase is confirmed?",
                "These words are the only way in if you forget the password. You can make new ones the next time you open the vault.",
                "Go back", "Close")
            : await Ask("Stop and close?", $"{_running?.Doing}. What is finished is kept.", "Go back", "Stop and close");
        if (answer != 1) return;
        _closeAnyway = true;
        Close();
    }
}
