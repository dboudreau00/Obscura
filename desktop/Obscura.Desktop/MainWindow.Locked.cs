using Avalonia.Controls;
using Avalonia.Threading;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>Everything before the vault is open: which folder, create, unlock, and what to do when its manifest is lost.</summary>
public partial class MainWindow
{
    private const int MinPasswordLength = 8;

    private void ShowFolder()
    {
        SetStatus("");
        Show(Ui.Column(Ui.Panel(
            Ui.Row(Ui.Heading("Where is your vault?"), Ui.Info(
                "Who can read what is in the folder",
                "Files are encrypted on this computer before anything is written. Whoever keeps the folder, be it a sync service, a network drive or a USB stick, gets files with meaningless names and contents.",
                "So the folder decides how safe your files are from getting lost, and not who can read them.")),
            Ui.Muted("Choose the folder of an existing vault, or an empty folder for a new one."),
            Ui.Muted("A folder that OneDrive, Dropbox, Google Drive or Syncthing keeps in sync works too. A vault made in the Obscura web console or on a phone opens here once its folder is on this computer."),
            Ui.Row(Ui.Button("Choose a folder", ChooseFolder)))));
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

    private Button AnotherFolder() => Ui.Button("Choose another folder", ChooseFolder, "ghost");

    // ── create ───────────────────────────────────────────────────────────────

    private void ShowCreate()
    {
        SetStatus("");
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
        Show(Ui.Column(Ui.Panel(
            Ui.Row(Ui.Heading("Create a vault"), Ui.Info(
                "Nobody can reset this password",
                "It is stretched into the key that opens your files, and it is not stored anywhere. There is no account and no server to ask.",
                "Next you get 24 words. They are the second way in, for the day you forget the password.")),
            password,
            repeat,
            problem,
            Ui.Row(Ui.Button("Create vault", Create), AnotherFolder()))));
        FocusFirst(password);
    }

    // ── unlock ───────────────────────────────────────────────────────────────

    private void ShowUnlock()
    {
        SetStatus("");
        var password = Ui.Secret("Password");
        var problem = Ui.Problem();
        var unlock = new Button { Content = "Unlock" };

        void WaitIfNeeded()
        {
            var left = _session.Throttle.Remaining;
            unlock.IsEnabled = left == TimeSpan.Zero;
            unlock.Content = left == TimeSpan.Zero ? "Unlock" : $"Wait {Math.Ceiling(left.TotalSeconds):0} s";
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

        unlock.Click += (_, _) => Unlock();
        password.OnEnter(Unlock);

        var phrase = Ui.PhraseBox("Your 24 words");
        var hint = Ui.Faint("");
        var phraseProblem = Ui.Problem();
        var byPhrase = new Button { Content = "Unlock with the phrase", IsEnabled = false };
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
            phraseProblem.Say("These words are a valid phrase, but not the one for this vault.");
        }

        byPhrase.Click += (_, _) => UnlockByPhrase();
        Show(Ui.Column(
            Ui.Panel(
                Ui.Heading("Unlock your vault"),
                Ui.Row(password, unlock),
                problem,
                Ui.Row(AnotherFolder(), Ui.Button("Restore from a key backup", ShowRestore, "ghost"))),
            Ui.Panel(
                Ui.Heading("Forgot the password?"),
                phrase,
                hint,
                phraseProblem,
                Ui.Row(byPhrase))));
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
        SetStatus("");
        var newer = status.State == VaultState.Newer;
        Show(Ui.Column(Ui.Panel(
            Ui.Heading(newer ? "This vault needs a newer Obscura" : "This vault cannot be opened"),
            Ui.Muted(status.Problem!.Message),
            newer ? Ui.Row(AnotherFolder()) : Ui.Row(Ui.Button("Restore from a key backup", ShowRestore), AnotherFolder()))));
    }

    private void ShowRestore()
    {
        SetStatus("");
        string? backup = null;
        var protection = VaultExporter.Protection.None;
        var chosen = Ui.Faint("");
        var passphrase = Ui.Secret("Passphrase of the key backup");
        var password = Ui.Secret("Password of the vault");
        var phrase = Ui.PhraseBox("Or the 24 words");
        var hint = Ui.Faint("");
        var problem = Ui.Problem();
        var restore = new Button { Content = "Restore and unlock" };
        var fields = new StackPanel { Spacing = 12, IsVisible = false };
        foreach (var control in new Control[] { passphrase, password, phrase, hint, problem, Ui.Row(restore) }) fields.Children.Add(control);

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
        restore.Click += (_, _) => Restore();
        passphrase.OnEnter(() => password.Focus());
        password.OnEnter(Restore);
        Show(Ui.Column(Ui.Panel(
            Ui.Row(Ui.Heading("Restore from a key backup"), Ui.Info(
                "What a restore does",
                "A key backup holds the file that opens the vault. Obscura checks that it belongs to the encrypted files in this folder, opens the vault with it, and only then puts it in place.",
                "If the password was changed after the backup was made, the old password works again and the newer one does not.")),
            Ui.Row(Ui.Button("Choose the key backup", ChooseBackup), chosen),
            fields,
            Ui.Row(Ui.Button("Back", () => OpenFolder(_session.FolderPath), "ghost")))));
    }
}
