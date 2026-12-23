using Avalonia.Controls;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.Platform.Storage;
using Avalonia.Threading;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>
/// The desktop shell.
///
/// Screens are built in code rather than as separate XAML views. That is a deliberate trade for a
/// four-screen app: the flow — choose a folder, unlock, write the phrase down, browse — is legible
/// in one file, and there is no binding layer to go wrong between a view model and a control that
/// only ever shows one thing.
/// </summary>
public partial class MainWindow : Window
{
    private readonly VaultSession _session = new();
    private string _pendingPhrase = "";
    private string _pendingCode = "";
    private string _currentPath = "";

    public MainWindow()
    {
        // InitializeComponent, not AvaloniaXamlLoader.Load. The loader inflates the XAML but does
        // not bind the `x:Name` fields, so every named control was still null and the first line
        // touching one threw before the window ever appeared.
        InitializeComponent();
        LockButton.Click += (_, _) => LockNow();

        // `--vault <folder>` opens straight to unlock. A desktop app should be able to do this:
        // it is what makes a shortcut per vault, or a folder context-menu entry, possible at all,
        // and it skips a picker for anyone who always opens the same vault.
        var argv = Environment.GetCommandLineArgs();
        var flag = Array.IndexOf(argv, "--vault");
        if (flag >= 0 && flag + 1 < argv.Length && Directory.Exists(argv[flag + 1]))
        {
            _session.UseFolder(argv[flag + 1]);
            ShowUnlock();
            return;
        }

        ShowStorageSetup();
    }

    // ── chrome ───────────────────────────────────────────────────────────────

    private void SetStatus(string message, bool busy = false)
    {
        StatusText.Text = message;
        Beacon.Fill = new SolidColorBrush(busy ? Palette.Gold : Palette.TextFaint);
        StatusRight.Text = _session.IsOpen ? "Unlocked" : "Locked";
        LockButton.IsVisible = _session.IsOpen;
    }

    private void SetLock(LockState state) => HeaderLock.State = state;

    /// <summary>Cross-fade the screen rather than swapping it, so the window reads as one place.</summary>
    private async void Show(Control content)
    {
        Screen.Opacity = 0;
        Screen.Content = content;
        await Task.Delay(16);
        Screen.Opacity = 1;
    }

    /// <summary>
    /// A dark card with a gold hairline along its top edge.
    ///
    /// The children go in a single-column <see cref="Grid"/> rather than a <see cref="StackPanel"/>,
    /// and that is load-bearing rather than a style choice. A vertical StackPanel takes its width
    /// from the widest child it measures, so a long paragraph sized the panel instead of wrapping
    /// inside it — the first card's text ran past the border and was clipped at the window edge
    /// while the card below it wrapped correctly. A Grid hands each row exactly the column width,
    /// which is what makes the wrap happen where the border is.
    /// </summary>
    private static Border Panel(params Control[] children)
    {
        var grid = new Grid { RowDefinitions = new RowDefinitions("Auto") };
        grid.Children.Add(new Border { Classes = { "hairline" }, Margin = new Avalonia.Thickness(0, -20, 0, 0) });

        for (var i = 0; i < children.Length; i++)
        {
            grid.RowDefinitions.Add(new RowDefinition(GridLength.Auto));
            var child = children[i];
            child.Margin = new Avalonia.Thickness(0, i == 0 ? 8 : 12, 0, 0);
            Grid.SetRow(child, i + 1);
            grid.Children.Add(child);
        }

        return new Border { Classes = { "panel" }, Child = grid };
    }

    private static TextBlock Heading(string text) => new() { Text = text, Classes = { "title" } };

    private static TextBlock Muted(string text) => new() { Text = text, Classes = { "muted" } };

    private static TextBlock Faint(string text) => new() { Text = text, Classes = { "faint" } };

    /// <summary>
    /// The "i" bubble, as a hover/click flyout.
    ///
    /// The desktop has the same problem as the other two clients: this app has a lot to say and most
    /// of it is bad news, and four sentences of caveat under every control is how you train someone
    /// to read none of it. The screen states the fact; the reasoning sits one click away.
    /// </summary>
    private static Button Info(string title, params string[] paragraphs)
    {
        var body = new StackPanel { Spacing = 10, MaxWidth = 380 };
        body.Children.Add(new TextBlock
        {
            Text = title,
            FontWeight = FontWeight.SemiBold,
            Foreground = new SolidColorBrush(Palette.GoldBright),
        });
        foreach (var paragraph in paragraphs) body.Children.Add(Muted(paragraph));

        return new Button
        {
            Content = "i",
            Width = 22,
            Height = 22,
            Padding = new Avalonia.Thickness(0),
            FontStyle = FontStyle.Italic,
            HorizontalContentAlignment = HorizontalAlignment.Center,
            VerticalContentAlignment = VerticalAlignment.Center,
            Classes = { "ghost" },
            CornerRadius = new Avalonia.CornerRadius(11),
            Flyout = new Flyout { Content = body, Placement = PlacementMode.Bottom },
        };
    }

    private static StackPanel Row(params Control[] children)
    {
        var row = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        foreach (var child in children) row.Children.Add(child);
        return row;
    }

    // ── screen: where should the vault live ──────────────────────────────────

    private void ShowStorageSetup()
    {
        SetLock(LockState.Locked);
        SetStatus("Choose where the encrypted files should be kept.");

        var chosen = Faint("No folder chosen yet.");
        var openButton = new Button { Content = "Open this vault", IsEnabled = false };
        string? folder = null;

        var browse = new Button { Classes = { "ghost" }, Content = "Choose a folder…" };
        browse.Click += async (_, _) =>
        {
            var picked = await StorageProvider.OpenFolderPickerAsync(new FolderPickerOpenOptions
            {
                Title = "Where should the encrypted vault live?",
                AllowMultiple = false,
            });
            var path = picked.FirstOrDefault()?.TryGetLocalPath();
            if (path is null) return;
            folder = path;
            chosen.Text = path;
            openButton.IsEnabled = true;
        };

        openButton.Click += (_, _) =>
        {
            if (folder is null) return;
            _session.UseFolder(folder);
            ShowUnlock();
        };

        Show(new StackPanel
        {
            Spacing = 18,
            Children =
            {
                Panel(
                    Row(Heading("Where should your vault live?"), Info(
                        "What the folder choice does not change",
                        "Encryption happens on this machine, before anything is written. Whatever holds the folder — a local disk, a synced drive, a network share — receives files with meaningless names and no readable contents.",
                        "So this is a choice about durability and reach, not about who can read your files. Nobody can read your files.")),
                    Muted("Pick an empty folder for a new vault, or an existing Obscura folder to open one. A folder inside Dropbox, Drive or OneDrive works: they sync the ciphertext and never see anything else."),
                    Row(browse),
                    chosen,
                    Row(openButton)),
                Panel(
                    Heading("Bring a vault from your phone"),
                    Muted("Point this at a folder holding a vault written by the Android app or the web console and it opens with the same password. The format is identical, and all three implementations are held to the same test vectors.")),
            },
        });
    }

    // ── screen: unlock ───────────────────────────────────────────────────────

    private void ShowUnlock()
    {
        SetLock(LockState.Locked);
        var exists = _session.HasVault;
        SetStatus(exists ? "Vault found. Unlock it." : "No vault in that folder yet — create one.");

        var password = new TextBox { PasswordChar = '•', PlaceholderText = "Vault password", Width = 340 };
        var phrase = new TextBox
        {
            PlaceholderText = "Or type your 24 words here",
            AcceptsReturn = true,
            Height = 96,
            Width = 460,
            TextWrapping = TextWrapping.Wrap,
            FontFamily = new FontFamily("Cascadia Mono, Consolas, monospace"),
        };
        var message = new TextBlock { Foreground = new SolidColorBrush(Palette.Bad), IsVisible = false };
        var phraseState = Faint(" ");

        var unlock = new Button { Content = exists ? "Unlock" : "Create vault" };
        var byPhrase = new Button { Classes = { "ghost" }, Content = "Unlock with phrase", IsEnabled = false };

        // Live, and quiet about it: someone halfway through typing is not making an error.
        phrase.TextChanged += (_, _) =>
        {
            var words = RecoveryPhrase.Split(phrase.Text ?? "");
            if (words.Count == 0) { phraseState.Text = " "; byPhrase.IsEnabled = false; return; }
            if (words.Count < RecoveryPhrase.WordCount)
            {
                phraseState.Text = $"{words.Count} of {RecoveryPhrase.WordCount} words";
                byPhrase.IsEnabled = false;
                return;
            }
            if (words.Count > RecoveryPhrase.WordCount)
            {
                phraseState.Text = $"{words.Count} words — a phrase is {RecoveryPhrase.WordCount}";
                byPhrase.IsEnabled = false;
                return;
            }
            try
            {
                var secret = RecoveryPhrase.Decode(phrase.Text ?? "");
                phraseState.Text = $"Valid phrase · check value {RecoveryPhrase.Fingerprint(secret)}";
                System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);
                byPhrase.IsEnabled = true;
            }
            catch (PhraseException error)
            {
                phraseState.Text = error.Message;
                byPhrase.IsEnabled = false;
            }
        };

        async Task RunUnlock(Func<Task<bool>> attempt, string workingText)
        {
            message.IsVisible = false;
            unlock.IsEnabled = false;
            byPhrase.IsEnabled = false;
            SetLock(LockState.Working);
            SetStatus(workingText, busy: true);
            try
            {
                if (await attempt())
                {
                    SetLock(LockState.Unlocked);
                    if (_pendingPhrase.Length > 0) ShowPhrase();
                    else ShowFiles();
                    return;
                }
                SetLock(LockState.Denied);
                message.Text = "That did not open the vault. Check it and try again.";
                message.IsVisible = true;
                SetStatus("Unlock failed.");
            }
            catch (Exception error)
            {
                SetLock(LockState.Denied);
                message.Text = error.Message;
                message.IsVisible = true;
                SetStatus("Unlock failed.");
            }
            finally
            {
                unlock.IsEnabled = true;
                await Task.Delay(700);
                if (!_session.IsOpen) SetLock(LockState.Locked);
            }
        }

        unlock.Click += async (_, _) =>
        {
            var typed = password.Text ?? "";
            if (typed.Length == 0) return;
            if (!exists && typed.Length < 8)
            {
                message.Text = "Use at least 8 characters for a new vault.";
                message.IsVisible = true;
                return;
            }
            await RunUnlock(async () => await Task.Run(() =>
            {
                if (exists) return _session.Unlock(typed);
                var created = _session.Create(typed);
                _pendingPhrase = created.Phrase;
                _pendingCode = created.Code;
                return true;
            }), exists ? "Deriving your key…" : "Creating the vault…");
        };

        byPhrase.Click += async (_, _) =>
        {
            var typed = phrase.Text ?? "";
            await RunUnlock(async () => await Task.Run(() => _session.UnlockWithPhrase(typed)), "Opening with your phrase…");
        };

        Show(new StackPanel
        {
            Spacing = 18,
            Children =
            {
                Panel(
                    Row(Heading(exists ? "Unlock your vault" : "Create a vault"), Info(
                        "What unlocking actually does",
                        "Your password is stretched with Argon2id — deliberately slow and memory-hungry — into a key that unwraps the vault's master key. That is why this takes a second or two, and why a stolen copy of your vault is expensive to attack.",
                        "The master key exists in memory only while the vault is open, and locking overwrites the bytes rather than merely dropping the reference.",
                        "Nothing is sent anywhere to check the password. There is no server to ask.")),
                    Muted(_session.FolderPath),
                    Row(password, unlock),
                    message,
                    exists
                        ? Faint("Lost the password? Use your recovery phrase below.")
                        : Faint("You will be shown a 24-word recovery phrase once, right after this.")),
                exists
                    ? Panel(
                        Row(Heading("Recovery phrase"), Info(
                            "When you would use this",
                            "The phrase carries the same 256-bit secret as your password's wrap, written so it survives being copied onto paper. It is the only other way in.",
                            "Capitals, line breaks and numbering are all fine — paste it however you wrote it down.")),
                        phrase,
                        phraseState,
                        Row(byPhrase))
                    : new StackPanel(),
            },
        });
    }

    // ── screen: the phrase, shown once ───────────────────────────────────────

    private void ShowPhrase()
    {
        SetLock(LockState.Unlocked);
        SetStatus("Write this down. It cannot be shown again.");

        var words = _pendingPhrase.Split(' ');
        var secret = RecoveryPhrase.Decode(_pendingPhrase);
        var fingerprint = RecoveryPhrase.Fingerprint(secret);
        System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);

        var grid = new WrapPanel { ItemWidth = 190, ItemHeight = 42 };
        for (var i = 0; i < words.Length; i++)
        {
            grid.Children.Add(new Border
            {
                Background = new SolidColorBrush(Palette.Ink950),
                BorderBrush = new SolidColorBrush(Palette.Line),
                BorderThickness = new Avalonia.Thickness(1),
                CornerRadius = new Avalonia.CornerRadius(8),
                Margin = new Avalonia.Thickness(0, 0, 8, 8),
                Padding = new Avalonia.Thickness(12, 8),
                Child = Row(
                    new TextBlock { Text = $"{i + 1}", Classes = { "faint" }, Width = 22 },
                    new TextBlock { Text = words[i], Classes = { "mono" } }),
            });
        }

        // Three positions, chosen once. Re-rolling on every keystroke would let someone retry their
        // way past the quiz without ever knowing a word.
        var positions = RecoveryPhrase.ConfirmationPositions(3);
        var answers = positions.Select(p => new TextBox
        {
            PlaceholderText = $"word {p + 1}",
            Width = 150,
            FontFamily = new FontFamily("Cascadia Mono, Consolas, monospace"),
        }).ToList();

        var quizResult = new TextBlock { IsVisible = false };
        var check = new Button { Content = "Check" };
        var done = new Button { Content = "Done — open the vault", IsEnabled = false };

        check.Click += (_, _) =>
        {
            var correct = positions
                .Select((p, i) => (answers[i].Text ?? "").Trim().ToLowerInvariant() == words[p])
                .All(ok => ok);
            quizResult.IsVisible = true;
            quizResult.Text = correct
                ? "Matches."
                : "That is not what was on screen. Check your copy against the numbers.";
            quizResult.Foreground = new SolidColorBrush(correct ? Palette.Good : Palette.Bad);
            done.IsEnabled = correct;
        };

        done.Click += (_, _) =>
        {
            _pendingPhrase = "";
            _pendingCode = "";
            ShowFiles();
        };

        var copy = new Button { Classes = { "ghost" }, Content = "Copy" };
        copy.Click += async (_, _) =>
        {
            if (Clipboard is not null) await Clipboard.SetTextAsync(_pendingPhrase);
            SetStatus("Copied. Clear your clipboard when you are done.");
        };

        var save = new Button { Classes = { "ghost" }, Content = "Save as a text file…" };
        save.Click += async (_, _) =>
        {
            var file = await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save your recovery phrase",
                SuggestedFileName = $"obscura-recovery-{fingerprint}.txt",
                DefaultExtension = "txt",
            });
            if (file is null) return;
            var body =
                $"Obscura recovery phrase\nWritten {DateTime.UtcNow:yyyy-MM-dd}\nCheck value: {fingerprint}\n\n" +
                string.Join('\n', words.Select((w, i) => $"{i + 1,2}. {w}")) +
                $"\n\nShort form: {_pendingCode}\n\nAnyone holding this can open the vault. Nobody can reset it for you.\n";
            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(body);
            SetStatus("Saved. A file on the same disk as the vault is not a backup — move it.");
        };

        var quizRow = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 10 };
        foreach (var box in answers) quizRow.Children.Add(box);

        Show(new StackPanel
        {
            Spacing = 18,
            Children =
            {
                Panel(
                    Row(Heading("Your recovery phrase"), Info(
                        "Why 24 words?",
                        "The phrase carries 256 bits of randomness — the same secret as the short code, written in a form you can copy onto paper without misreading it.",
                        "Words fail loudly. A misspelling is not in the list, and a swapped pair fails the built-in checksum. A mistyped character in a base32 code fails silently, on the day you need it.",
                        "It is the standard BIP-39 English wordlist, so any offline tool that handles seed phrases can read it back. Obscura is not required to recover it.")),
                    Muted("Shown once. It is not stored anywhere and cannot be shown again."),
                    grid,
                    Row(copy, save),
                    Row(
                        new TextBlock { Text = fingerprint, Classes = { "mono" }, FontSize = 20 },
                        new TextBlock { Text = "check value", Classes = { "faint" }, VerticalAlignment = VerticalAlignment.Center },
                        Info(
                            "What the check value is for",
                            "Two bytes of a hash of the phrase. Type the phrase back in later and Obscura shows the same four characters — so you can verify a transcription without unlocking anything.",
                            "It reveals nothing useful: 16 bits of a hash cannot be worked backwards into a 256-bit secret. Write it at the top of the page, not next to the words."))),
                Panel(
                    Heading("Confirm three of them"),
                    Muted("Not ceremony — it is the only evidence available that the phrase left the screen. A checkbox saying \"I saved it\" is a checkbox."),
                    quizRow,
                    quizResult,
                    Row(check, done)),
            },
        });
    }

    // ── screen: files ────────────────────────────────────────────────────────

    private void ShowFiles(string path = "")
    {
        _currentPath = path;
        SetLock(LockState.Unlocked);

        var list = new ListBox { MaxHeight = 420 };
        var entries = _session.List(path);
        var visible = entries.Where(e => !(path.Length == 0 && e.Name == ".obscura")).ToList();

        foreach (var entry in visible)
        {
            list.Items.Add(new ListBoxItem
            {
                Tag = entry,
                Content = Row(
                    new TextBlock
                    {
                        Text = entry.IsDirectory ? "▸" : "◆",
                        Foreground = new SolidColorBrush(entry.IsDirectory ? Palette.Gold : Palette.TextFaint),
                        Width = 20,
                    },
                    new TextBlock { Text = entry.Name, VerticalAlignment = VerticalAlignment.Center }),
            });
        }

        list.DoubleTapped += (_, _) =>
        {
            if (list.SelectedItem is not ListBoxItem { Tag: Vault.Entry entry }) return;
            if (entry.IsDirectory) ShowFiles(path.Length == 0 ? entry.Name : $"{path}/{entry.Name}");
        };

        var up = new Button { Classes = { "ghost" }, Content = "Up", IsEnabled = path.Length > 0 };
        up.Click += (_, _) =>
        {
            var index = path.LastIndexOf('/');
            ShowFiles(index < 0 ? "" : path[..index]);
        };

        var add = new Button { Content = "Add files…" };
        add.Click += async (_, _) =>
        {
            var files = await StorageProvider.OpenFilePickerAsync(new FilePickerOpenOptions
            {
                Title = "Encrypt into the vault",
                AllowMultiple = true,
            });
            if (files.Count == 0) return;

            SetStatus($"Encrypting {files.Count} file(s)…", busy: true);
            SetLock(LockState.Working);
            var added = 0;
            foreach (var file in files)
            {
                var local = file.TryGetLocalPath();
                if (local is null) continue;
                var name = Path.GetFileName(local);
                var bytes = await File.ReadAllBytesAsync(local);
                await Task.Run(() => _session.Write(path.Length == 0 ? name : $"{path}/{name}", bytes));
                added++;
            }
            SetLock(LockState.Unlocked);
            SetStatus($"Encrypted and stored {added} file(s).");
            ShowFiles(path);
        };

        var save = new Button { Classes = { "ghost" }, Content = "Save a copy…", IsEnabled = false };
        list.SelectionChanged += (_, _) =>
            save.IsEnabled = list.SelectedItem is ListBoxItem { Tag: Vault.Entry { IsDirectory: false } };

        save.Click += async (_, _) =>
        {
            if (list.SelectedItem is not ListBoxItem { Tag: Vault.Entry entry }) return;
            var file = await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save the decrypted file",
                SuggestedFileName = entry.Name,
            });
            if (file is null) return;

            SetStatus($"Decrypting {entry.Name}…", busy: true);
            var full = path.Length == 0 ? entry.Name : $"{path}/{entry.Name}";
            var bytes = await Task.Run(() => _session.Read(full));
            await using var stream = await file.OpenWriteAsync();
            await stream.WriteAsync(bytes);
            SetStatus($"Saved {entry.Name}.");
        };

        var export = new Button { Classes = { "ghost" }, Content = "Export everything…", IsEnabled = visible.Count > 0 };
        export.Click += async (_, _) =>
        {
            var file = await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Export the whole vault, decrypted",
                SuggestedFileName = $"obscura-export-{DateTime.UtcNow:yyyy-MM-dd}.zip",
                DefaultExtension = "zip",
            });
            if (file is null) return;

            SetStatus("Decrypting the whole vault…", busy: true);
            SetLock(LockState.Working);
            try
            {
                await using var stream = await file.OpenWriteAsync();
                var summary = await Task.Run(() => _session.Export(stream));
                SetStatus(
                    $"Exported {summary.Files} file(s), {summary.Bytes / 1024} KB" +
                    (summary.Failures.Count > 0 ? $" — {summary.Failures.Count} could not be read." : "."));
            }
            catch (Exception error)
            {
                SetStatus($"Export failed: {error.Message}");
            }
            finally
            {
                SetLock(LockState.Unlocked);
            }
        };

        var keyBackup = new Button { Classes = { "ghost" }, Content = "Key backup…" };
        keyBackup.Click += async (_, _) =>
        {
            var file = await StorageProvider.SaveFilePickerAsync(new FilePickerSaveOptions
            {
                Title = "Save the key backup",
                SuggestedFileName = "obscura-key-backup.json",
                DefaultExtension = "json",
            });
            if (file is null) return;
            await using var stream = await file.OpenWriteAsync();
            await using var writer = new StreamWriter(stream);
            await writer.WriteAsync(_session.KeyBackup());
            SetStatus("Key backup saved. Keep it where you would keep the vault.");
        };

        SetStatus(visible.Count == 0 ? "This folder is empty." : $"{visible.Count} item(s).");

        var crumbs = Row(
            new TextBlock
            {
                Text = path.Length == 0 ? "Vault" : $"Vault / {path.Replace("/", " / ")}",
                Foreground = new SolidColorBrush(Palette.Gold),
                VerticalAlignment = VerticalAlignment.Center,
            },
            up);

        Control body = visible.Count == 0
            ? new StackPanel
            {
                Spacing = 12,
                Margin = new Avalonia.Thickness(0, 30, 0, 30),
                HorizontalAlignment = HorizontalAlignment.Center,
                Children =
                {
                    new LockMark { State = LockState.Unlocked, Width = 56, Height = 58, HorizontalAlignment = HorizontalAlignment.Center },
                    new TextBlock { Text = "This folder is empty", Classes = { "title" }, HorizontalAlignment = HorizontalAlignment.Center },
                    Muted("Add files and they are encrypted here, on this machine, before anything is written."),
                },
            }
            : list;

        Show(new StackPanel
        {
            Spacing = 18,
            Children =
            {
                Panel(crumbs, body, Row(add, save)),
                Panel(
                    Row(Heading("Getting your files out"), Info(
                        "Two different backups",
                        "Export everything writes a ZIP of your files, decrypted, readable by anything. It is the escape hatch — the thing that makes this a place you keep files rather than a place they get stuck. The archive has no protection of its own.",
                        "Key backup writes one small JSON file holding your wrapped keys and the vault id — no plaintext, no readable key. It covers the one failure that otherwise destroys a vault whose data is completely intact: the manifest going missing from the folder.",
                        "The key backup is still worth protecting. Anyone holding it can try passwords against it offline, as fast as their hardware allows, with nothing rate-limiting them.")),
                    Row(export, keyBackup)),
            },
        });
    }

    private void LockNow()
    {
        _session.Lock();
        SetLock(LockState.Locked);
        SetStatus("Vault locked. The key has been wiped from memory.");
        ShowUnlock();
    }
}
