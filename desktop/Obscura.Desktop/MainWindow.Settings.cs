using System.Globalization;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Layout;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>Password, phrase, backups, export and the lock timer.</summary>
public partial class MainWindow
{
    private void ShowSettings()
    {
        var cards = new Cards();
        foreach (var card in new[] { PasswordCard(), PhraseCard(), WaysInCard(), KeyBackupCard(), ExportCard(), LockCard() }) cards.Children.Add(card);
        var head = Ui.Head("Settings", new TextBlock { Text = VaultName, Classes = { "name" }, FontSize = 19, MaxWidth = 340, [TextElement.ForegroundProperty] = Application.Current!.FindResource("Muted") });
        Show(Ui.Scrolling(new StackPanel { Spacing = 14, Margin = new Thickness(26, 18, 26, 40), Children = { head, cards } }), Tab.Settings);
    }

    // ── password and phrase ──────────────────────────────────────────────────

    private Border PasswordCard()
    {
        var current = Ui.Secret("Current password");
        var next = Ui.Secret("New password");
        var repeat = Ui.Secret("The new password again");
        var problem = Ui.Problem();

        // For someone who has forgotten the current one and opened the vault with the phrase.
        var phrase = Ui.PhraseBox("Your 24 words");
        var hint = Ui.Hint();
        phrase.TextChanged += (_, _) => CheckPhrase(phrase.Text, hint);
        phrase.IsVisible = false;
        Button other = null!;
        other = Ui.Button("I forgot the current password", () =>
        {
            var byPhrase = !phrase.IsVisible;
            phrase.IsVisible = byPhrase;
            current.IsVisible = !byPhrase;
            other.SetText(byPhrase ? "Use the current password" : "I forgot the current password");
            problem.Say(null);
            (byPhrase ? phrase : current).Focus();
        }, "link flush");

        async void Change()
        {
            var (old, typed) = (current.Text ?? "", next.Text ?? "");
            var words = phrase.IsVisible ? phrase.Text ?? "" : null;
            var wait = _session.Throttle.Remaining;
            problem.Say(
                words is not null && !CheckPhrase(words, hint) ? "Type all 24 words."
                // Nobody guesses a phrase, and it is what helps when the password does not come back to mind.
                : words is null && wait > TimeSpan.Zero ? $"Too many wrong passwords. Wait {Math.Ceiling(wait.TotalSeconds):0} s and try again."
                : words is null && old.Length == 0 ? "Type the current password."
                : typed.Length < MinPasswordLength ? $"Use at least {MinPasswordLength} characters."
                : typed != repeat.Text ? "The two new passwords are not the same."
                : null);
            if (problem.IsVisible) return;

            var vault = OpenVault;
            ObscuraException? wrong = null;
            if (!await Run("Changing the password", async _ =>
            {
                try
                {
                    await Task.Run(() =>
                    {
                        if (words is null) Keyring.ChangePassword(vault, old, typed);
                        else VaultSession.WithSecret(words, secret => { Keyring.ResetPassword(vault, secret, typed); return true; });
                    });
                }
                catch (Exception error) when (error is WrongPasswordException or WrongPhraseException)
                {
                    wrong = (ObscuraException)error;
                }
            }, Kind.Short)) return;
            if (wrong is not null)
            {
                if (words is null) _session.Throttle.RecordFailure();
                problem.Say(wrong.Message);
                current.SelectAll();
                (words is null ? current : phrase).Focus();
                return;
            }
            _session.Throttle.RecordSuccess();
            ShowSettings();
            Notify("The password is changed. A key backup made before still opens with the old one, so make a new backup.");
        }

        current.OnEnter(() => next.Focus());
        next.OnEnter(() => repeat.Focus());
        repeat.OnEnter(Change);
        return Ui.Panel(
            Ui.Row(Ui.Heading("Password"), Ui.Info(
                "What a new password does not do",
                "It protects this vault from now on. Whoever copied the folder before can still open that copy with the old password.",
                "If you think that has happened, make a new vault and move your files there.")),
            new StackPanel { Children = { Ui.Field(current), Ui.Field(phrase, hint) } }, Ui.Field(next), Ui.Field(repeat), problem, new Ends(Ui.Button("Change the password", Change, "second"), other));
    }

    private Border PhraseCard()
    {
        async void Ask_()
        {
            var answer = await Ask("Make a new recovery phrase?",
                "You get 24 new words to write down. Once you have confirmed them, the old phrase no longer opens this vault.",
                "Make a new phrase", "Cancel");
            if (answer == 0 && IsOpen) NewPhrase();
        }
        return Ui.Panel(Ui.Heading("Recovery phrase"),
            Ui.Muted("The words cannot be shown again. If you do not have them any more, make new ones."),
            Ui.Row(Ui.Button("Make a new phrase", Ask_, "second")));
    }

    private static string NameOf(KeyWrap wrap) => wrap.Type switch
    {
        "password" => "Password",
        "recovery" => "Recovery phrase",
        _ => wrap.Label,
    };

    private Border WaysInCard()
    {
        var rows = new StackPanel { Spacing = 8 };
        foreach (var wrap in OpenVault.Manifest.KeyWraps)
        {
            var line = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), MinHeight = 34 };
            line.Children.Add(new TextBlock
            {
                Text = wrap.CreatedAt is { Length: >= 10 } date ? $"{NameOf(wrap)}, since {date[..10]}" : NameOf(wrap),
                VerticalAlignment = VerticalAlignment.Center,
            });
            // The password and the phrase are replaced, not removed. What is left to remove is a passkey or a device.
            if (wrap.Type is not ("password" or "recovery"))
            {
                var remove = Ui.Button("Remove", () => RemoveWay(wrap), "link flush danger");
                Grid.SetColumn(remove, 1);
                line.Children.Add(remove);
            }
            rows.Children.Add(line);
        }
        return Ui.Panel(Ui.Heading("What opens this vault"), rows);
    }

    private async void RemoveWay(KeyWrap wrap)
    {
        var answer = await Ask($"Remove {NameOf(wrap)}?", "It will no longer open this vault.", "Keep", "Remove");
        if (answer != 1 || !IsOpen) return;
        var vault = OpenVault;
        if (await Run("Removing", _ => Task.Run(() => Keyring.RemoveWrap(vault, wrap.Id)), Kind.Short)) ShowSettings();
    }

    // ── key backup ───────────────────────────────────────────────────────────

    private Border KeyBackupCard()
    {
        var passphrase = Ui.Secret("Passphrase for the backup");
        var repeat = Ui.Secret("The passphrase again");
        var phrase = Ui.PhraseBox("Your 24 words");
        var hint = Ui.Hint();
        var problem = Ui.Problem();
        phrase.TextChanged += (_, _) => CheckPhrase(phrase.Text, hint);

        var byPassphrase = new RadioButton { Content = "Seal it with a passphrase", IsChecked = true, GroupName = "seal" };
        var byPhrase = new RadioButton { Content = "Seal it with the recovery phrase", GroupName = "seal" };
        var open = new RadioButton { Content = "Leave it open", GroupName = "seal" };
        var forPassphrase = new StackPanel { Spacing = 14, Children = { Ui.Field(passphrase), Ui.Field(repeat) } };
        var forPhrase = new StackPanel { Children = { Ui.Field(phrase, hint) }, IsVisible = false };
        var forOpen = Ui.Muted("Whoever gets the file can try passwords on it as fast as their computer allows. Only a strong password holds up to that.");
        forOpen.IsVisible = false;
        void Chosen()
        {
            forPassphrase.IsVisible = byPassphrase.IsChecked == true;
            forPhrase.IsVisible = byPhrase.IsChecked == true;
            forOpen.IsVisible = open.IsChecked == true;
            problem.Say(null);
        }
        foreach (var choice in new[] { byPassphrase, byPhrase, open }) choice.IsCheckedChanged += (_, _) => Chosen();

        var how = new StackPanel { Spacing = 2, Children = { byPassphrase, byPhrase, open } };
        var fill = new StackPanel { Spacing = 14 };

        async void Save()
        {
            var vault = OpenVault;
            string Make() => VaultExporter.KeyBackup(vault);
            Func<string> make = Make;
            if (byPassphrase.IsChecked == true)
            {
                var typed = passphrase.Text ?? "";
                problem.Say(typed.Length < MinPasswordLength ? $"Use at least {MinPasswordLength} characters."
                    : typed != repeat.Text ? "The two passphrases are not the same." : null);
                if (problem.IsVisible) return;
                make = () => VaultExporter.SealedKeyBackup(vault, passphrase: typed);
            }
            else if (byPhrase.IsChecked == true)
            {
                var words = phrase.Text ?? "";
                if (!CheckPhrase(words, hint)) return;
                make = () => VaultSession.WithSecret(words, secret => VaultExporter.SealedKeyBackup(vault, recoverySecret: secret));
            }

            if (await AskWhere(() => Pickers.SaveAs("Save the key backup", "obscura-key-backup.json")) is not { } target) return;
            if (!await Run("Sealing the key backup", _ => Task.Run(() =>
            {
                var text = Enc.Utf8(make());
                Outgoing.Write(target, stream => stream.Write(text));
            }), Kind.Short)) return;
            passphrase.Text = repeat.Text = phrase.Text = "";
            Notify("Key backup saved. Keep it apart from the vault, so that one accident does not take both.");
        }

        foreach (var control in new Control[] { forPassphrase, forPhrase, forOpen, problem, Ui.Button("Save a key backup", Save, "wide") }) fill.Children.Add(control);
        var card = Ui.Panel(
            Ui.Row(Ui.Heading("Key backup"), Ui.Info(
                "What it is for",
                "One small file in the vault folder opens everything else. If it is lost or damaged, no password helps. A key backup is a copy of it.",
                "It does not contain your files. Keep a copy of the vault folder as well.")),
            new SideBySide { Children = { how, fill } });
        card.SetValue(Cards.IsWideProperty, true);
        return card;
    }

    // ── export ───────────────────────────────────────────────────────────────

    private Border ExportCard() => Ui.Panel(
        Ui.Heading("Export everything"),
        Ui.Muted("A ZIP file with all your files, decrypted. Anyone can open it."),
        Ui.Row(Ui.Button("Export everything", ExportAll, "second")));

    private async void ExportAll()
    {
        var vault = OpenVault;
        var name = $"obscura-export-{Now().ToString("yyyy-MM-dd", CultureInfo.InvariantCulture)}.zip";
        if (await AskWhere(() => Pickers.SaveAs("Export the whole vault", name)) is not { } target) return;

        VaultExporter.Summary? summary = null;
        if (!await Run("Exporting", running => Task.Run(() => Outgoing.Write(target, stream =>
            summary = VaultExporter.Export(vault, stream, onProgress: (_, count) => running.Doing = $"Exporting, {Ui.Count(count, "file")} so far", cancel: running.Token))))) return;
        ReportBatch(summary!.Files, "exported", summary.Failures, null);
    }

    // ── lock timer and folder ────────────────────────────────────────────────

    private Border LockCard()
    {
        var choices = Settings.AutoLockChoices;
        var box = new ComboBox
        {
            Width = 200,
            ItemsSource = choices.Select(minutes => minutes == 0 ? "Never" : Ui.Count(minutes, "minute")).ToList(),
            SelectedIndex = Array.IndexOf(choices, _settings.AutoLockMinutes),
        };
        Avalonia.Automation.AutomationProperties.SetName(box, "Lock after");
        box.SelectionChanged += (_, _) =>
        {
            _settings.AutoLockMinutes = choices[box.SelectedIndex];
            _settings.Save();
        };
        return Ui.Panel(
            Ui.Heading("Lock when not in use"),
            Ui.Row(new TextBlock { Text = "After", VerticalAlignment = VerticalAlignment.Center }, box),
            Ui.Row(Ui.Button("Lock and choose another folder", () =>
            {
                LockNow();
                ChooseFolder();
            }, "second")));
    }
}
