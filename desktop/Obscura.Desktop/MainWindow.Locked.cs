using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Threading;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>Everything before the vault is open: which folder, create, unlock, and what to do when its manifest is lost.</summary>
public partial class MainWindow
{
    private const int MinPasswordLength = 8;

    private void ShowFolder()
    {
        Show(UnderLock(
            Ui.Row(Ui.Title("Where is your vault?"), Ui.Info(
                "Who can read what is in the folder",
                "Files are encrypted on this computer before anything is written. Whoever keeps the folder, be it a sync service, a network drive or a USB stick, gets files with meaningless names and contents.",
                "So the folder decides how safe your files are from getting lost, and not who can read them.")),
            Ui.Muted("Choose the folder of an existing vault, or an empty folder for a new one."),
            Ui.Muted("A folder that OneDrive, Dropbox, Google Drive or Syncthing keeps in sync works too. A vault made in the Obscura web console or on a phone opens here once its folder is on this computer."),
            Ui.Button("Choose a folder", ChooseFolder, "wide", iconAfter: Icons.Arrow)), Tab.Closed, "folder");
    }

    private async void ChooseFolder()
    {
        string? folder = null;
        if (await Run("Choosing a folder", async _ => folder = await Pickers.Folder("Vault folder"), Kind.Dialog) && folder is not null)
        {
            OpenFolder(folder);
        }
    }

    private async void OpenFolder(string folder)
    {
        VaultStatus? status = null;
        var found = await Run("Looking in the folder", async _ => status = await Task.Run(() =>
        {
            _session.UseFolder(folder);
            return _session.Inspect();
        }), Kind.Short);
        if (!found)
        {
            // Run has said why. The other folder may still be there to choose.
            var why = NoticeText.Text!;
            ShowFolder();
            Notify(why, bad: true, "Try again", () => OpenFolder(folder));
            return;
        }

        _settings.LastFolder = _session.FolderPath;
        _settings.Save();
        switch (status!.State)
        {
            case VaultState.None:
                ShowCreate();
                break;
            case VaultState.Ready:
                ShowUnlock();
                break;
            default:
                ShowUnusable(status);
                break;
        }
    }

    private Button AnotherFolder() => Ui.Button("Choose another folder", ChooseFolder, "link flush");

    /// <summary>Which folder this is about, under the name of the vault.</summary>
    private TextBlock Where() => new() { Text = _session.FolderPath, Classes = { "faint" }, TextTrimming = TextTrimming.CharacterEllipsis, MaxLines = 2 };

    /// <summary>The name of the vault, on one line however long it is.</summary>
    private TextBlock VaultTitle()
    {
        var title = Ui.Title(VaultName);
        title.TextWrapping = TextWrapping.NoWrap;
        title.TextTrimming = TextTrimming.CharacterEllipsis;
        return title;
    }

    // ── create ───────────────────────────────────────────────────────────────

    private void ShowCreate()
    {
        var password = Ui.Secret("New password");
        var repeat = Ui.Secret("The same password again");
        var problem = Ui.Problem();

        async void Create()
        {
            var typed = password.Text ?? "";
            if (typed.Length < MinPasswordLength)
            {
                problem.Say($"Use at least {MinPasswordLength} characters.");
                password.Focus();
                return;
            }
            // Typed once and hidden, a slip of the finger would lock its owner out from the first day.
            if (typed != repeat.Text)
            {
                problem.Say("The two passwords are not the same.");
                repeat.Focus();
                return;
            }
            problem.Say(null);
            var words = "";
            if (!await Run("Creating the vault", async _ => words = await Task.Run(() => _session.Create(typed)), Kind.Short)) return;
            // Remembered until the quiz is passed. If the app is gone before that, the next unlock offers a new phrase.
            _settings.UnconfirmedPhrases.Add(_session.Vault!.VaultId);
            _settings.Save();
            ShowPhrase(words, replaces: false);
        }

        password.OnEnter(() => repeat.Focus());
        repeat.OnEnter(Create);
        Show(UnderLock(
            Ui.Row(Ui.Title("Create a vault"), Ui.Info(
                "Nobody can reset this password",
                "It is stretched into the key that opens your files, and it is not stored anywhere. There is no account and no server to ask.",
                "Next you get 24 words. They are the second way in, for the day you forget the password.")),
            Where(),
            Ui.Field(password),
            Ui.Field(repeat),
            problem,
            Ui.Button("Create vault", Create, "wide", iconAfter: Icons.Arrow),
            AnotherFolder()), Tab.Closed, "create");
        FocusFirst(password);
    }

    // ── unlock ───────────────────────────────────────────────────────────────

    private void ShowUnlock()
    {
        var password = Ui.Secret("Password");
        password.Classes.Add("first");
        var problem = Ui.Problem();
        Button unlock = null!;
        unlock = Ui.Button("Unlock", Unlock, "wide", iconAfter: Icons.Arrow);

        void WaitIfNeeded()
        {
            var left = _session.Throttle.Remaining;
            unlock.IsEnabled = left == TimeSpan.Zero;
            unlock.SetText(left == TimeSpan.Zero ? "Unlock" : $"Wait {Math.Ceiling(left.TotalSeconds):0} s");
            if (left > TimeSpan.Zero) DispatcherTimer.RunOnce(WaitIfNeeded, TimeSpan.FromMilliseconds(200));
        }

        async void Unlock()
        {
            var typed = password.Text ?? "";
            if (typed.Length == 0 || _session.Throttle.Remaining > TimeSpan.Zero) return;
            problem.Say(null);
            var opened = false;
            if (!await Run("Checking the password", async _ => opened = await Task.Run(() => _session.Unlock(typed)), Kind.Short)) return;
            if (opened)
            {
                _session.Throttle.RecordSuccess();
                EnterVault();
                return;
            }
            _session.Throttle.RecordFailure();
            SetLock(LockState.Denied);
            problem.Say("Wrong password.");
            password.SelectAll();
            password.Focus();
            WaitIfNeeded();
        }

        password.OnEnter(Unlock);

        var phrase = Ui.PhraseBox("Your 24 words");
        var hint = Ui.Hint();
        var phraseProblem = Ui.Problem();
        var byPhrase = Ui.Button("Unlock with the phrase", UnlockByPhrase, "wide", iconAfter: Icons.Arrow);
        byPhrase.IsEnabled = false;
        phrase.TextChanged += (_, _) => byPhrase.IsEnabled = CheckPhrase(phrase.Text, hint);

        async void UnlockByPhrase()
        {
            var typed = phrase.Text ?? "";
            phraseProblem.Say(null);
            var opened = false;
            if (!await Run("Opening the vault", async _ => opened = await Task.Run(() => _session.UnlockWithPhrase(typed)), Kind.Short)) return;
            if (opened)
            {
                _session.Throttle.RecordSuccess();
                PhraseConfirmed();
                EnterVault();
                return;
            }
            SetLock(LockState.Denied);
            phraseProblem.Say(new WrongPhraseException().Message);
        }

        // One or the other. Two ways to open the vault next to each other leave most people wondering whether they need both.
        var withPassword = new StackPanel { Spacing = 14 };
        var withPhrase = new StackPanel { Spacing = 14, IsVisible = false };
        void Use(bool words)
        {
            (withPassword.IsVisible, withPhrase.IsVisible) = (!words, words);
            (words ? phrase : password).Focus();
        }
        foreach (var control in new Control[] { Ui.Field(password), problem, unlock, Ui.Button("Forgot the password?", () => Use(words: true), "link flush") }) withPassword.Children.Add(control);
        foreach (var control in new Control[] { Ui.Field(phrase, hint), phraseProblem, byPhrase, Ui.Button("Use the password", () => Use(words: false), "link flush") }) withPhrase.Children.Add(control);
        Show(UnderLock(
            VaultTitle(),
            Where(),
            new Panel { Children = { withPassword, withPhrase } },
            Ui.Rule(),
            new Ends(AnotherFolder(), Ui.Button("Restore from a key backup", ShowRestore, "link flush"))), Tab.Closed, "unlock");
        WaitIfNeeded();
        FocusFirst(password);
    }

    /// <summary>
    /// Say how far a typed phrase is. Quiet about it: someone halfway through typing is not making a mistake.
    /// True when it is complete and its checksum fits.
    /// </summary>
    private static bool CheckPhrase(string? text, TextBlock hint)
    {
        var words = RecoveryPhrase.Split(text ?? "");
        if (words.Count < RecoveryPhrase.WordCount)
        {
            hint.Text = words.Count == 0 ? "" : $"{words.Count} of {RecoveryPhrase.WordCount} words";
            return false;
        }
        try
        {
            hint.Text = $"Check value {VaultSession.WithSecret(text!, RecoveryPhrase.Fingerprint)}";
            return true;
        }
        catch (PhraseException error)
        {
            hint.Text = error.Message;
            return false;
        }
    }

    /// <summary>The vault has just been opened, however that was done.</summary>
    private void EnterVault()
    {
        _lastActivity = Now();
        ShowFiles("");
        var vault = _session.Vault!;
        if (vault.PasswordFix == PasswordFix.Done)
        {
            Notify("Your password has been repaired. Until now it opened this vault only on this computer.");
        }
        else if (vault.PasswordFix == PasswordFix.Failed)
        {
            Notify("This password opens the vault only on this computer, and the folder could not be written to repair that. " +
                "Make it writable, then lock and unlock the vault once.", bad: true);
        }
        else if (_settings.UnconfirmedPhrases.Contains(vault.VaultId))
        {
            Notify("This vault has no recovery phrase that you confirmed. If you forget the password, nothing else opens it.",
                action: "Make a new phrase", act: NewPhrase);
        }
    }

    // ── a manifest that cannot be used ───────────────────────────────────────

    private void ShowUnusable(VaultStatus status)
    {
        var newer = status.State == VaultState.Newer;
        Control[] ways = newer
            ? [Ui.Button("Choose another folder", ChooseFolder, "wide second")]
            : [Ui.Button("Restore from a key backup", ShowRestore, "wide", iconAfter: Icons.Arrow), AnotherFolder()];
        Show(UnderLock([
            Ui.Title(newer ? "This vault needs a newer Obscura" : "This vault cannot be opened"),
            Where(),
            Ui.Muted(status.Problem!.Message),
            .. ways]), Tab.Closed, "unusable");
    }

    private void ShowRestore()
    {
        string? backup = null;
        var protection = VaultExporter.Protection.None;
        var chosen = Ui.Faint("");
        var passphrase = Ui.Secret("Passphrase of the key backup");
        var password = Ui.Secret("Password of the vault");
        var phrase = Ui.PhraseBox("Or the 24 words");
        var hint = Ui.Hint();
        var problem = Ui.Problem();
        var fields = new StackPanel { Spacing = 14, IsVisible = false };
        Button choose = null!;
        choose = Ui.Button("Choose the key backup", ChooseBackup);
        foreach (var control in new Control[] { Ui.Field(passphrase), Ui.Field(password), Ui.Field(phrase, hint), problem, Ui.Button("Restore and unlock", Restore, "wide", iconAfter: Icons.Arrow) }) fields.Children.Add(control);

        async void ChooseBackup()
        {
            IReadOnlyList<string> files = [];
            var read = await Run("Reading the key backup", async _ =>
            {
                files = await Pickers.Files("Key backup", many: false);
                if (files.Count == 0) return;
                backup = await File.ReadAllTextAsync(files[0]);
                protection = VaultExporter.ProtectionOf(backup);
            }, Kind.Short);
            if (!read || files.Count == 0) return;
            chosen.Text = Path.GetFileName(files[0]);
            passphrase.IsVisible = protection == VaultExporter.Protection.Passphrase;
            // Sealed with the phrase, it takes the phrase, and that opens the vault as well.
            password.IsVisible = protection != VaultExporter.Protection.RecoveryPhrase;
            fields.IsVisible = true;
            // Chosen. What comes next is the button under the boxes.
            choose.Classes.Add("second");
            (passphrase.IsVisible ? passphrase : password.IsVisible ? password : phrase).Focus();
        }

        async void Restore()
        {
            var words = string.IsNullOrWhiteSpace(phrase.Text) ? null : phrase.Text;
            if (words is not null && !CheckPhrase(words, hint)) return;
            if (words is null && string.IsNullOrEmpty(password.Text))
            {
                problem.Say(password.IsVisible ? "Type the password or the 24 words." : "Type the 24 words.");
                return;
            }
            problem.Say(null);
            var (seal, opener) = (passphrase.IsVisible ? passphrase.Text ?? "" : null, password.Text);
            var opened = false;
            if (!await Run("Restoring", async _ => opened = await Task.Run(() => _session.Restore(backup!, seal, opener, words)), Kind.Short)) return;
            if (opened)
            {
                if (words is not null) PhraseConfirmed();
                EnterVault();
                Notify("The vault is restored. Its password and phrase are the ones from the day of the key backup.");
                return;
            }
            SetLock(LockState.Denied);
            problem.Say(words is null ? "Wrong password. Nothing was changed." : "This phrase is not the one in the key backup. Nothing was changed.");
        }

        phrase.TextChanged += (_, _) => CheckPhrase(phrase.Text, hint);
        passphrase.OnEnter(() => password.Focus());
        password.OnEnter(Restore);
        Show(UnderLock(
            Ui.Row(Ui.Title("Restore from a key backup"), Ui.Info(
                "What a restore does",
                "A key backup holds the file that opens the vault. Obscura checks that it belongs to the encrypted files in this folder, opens the vault with it, and only then puts it in place.",
                "If the password was changed after the backup was made, the old password works again and the newer one does not.")),
            Where(),
            Ui.Row(choose, chosen),
            fields,
            Ui.Button("Back", () => OpenFolder(_session.FolderPath), "link flush", Icons.Back)), Tab.Closed, "restore");
    }
}
