using Avalonia;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input.Platform;
using Avalonia.Layout;
using Avalonia.Media;
using Obscura.Core;

namespace Obscura.Desktop;

/// <summary>The recovery phrase, alone on the screen until it is confirmed.</summary>
public partial class MainWindow
{
    /// <summary>A page without a menu: the lock and the name of the app small in the corner, and the rest for what is on the page.</summary>
    private ScrollViewer NextToLock(params Control[] rows)
    {
        _mark.Free().Width = 52;
        var column = Ui.Rows(rows);
        column.MaxWidth = 900;
        column.Margin = new Thickness(26, 14, 26, RoomForNotice);
        return Ui.Scrolling(new StackPanel
        {
            Children =
            {
                new StackPanel
                {
                    Orientation = Orientation.Horizontal,
                    Spacing = 14,
                    Margin = new Thickness(26, 16, 26, 0),
                    Children = { _mark, new TextBlock { Text = "OBSCURA", Classes = { "wordmark" }, FontSize = 18, LetterSpacing = 3.6, VerticalAlignment = VerticalAlignment.Center } },
                },
                column,
            },
        });
    }

    /// <summary>
    /// Words that are on the screen and not confirmed yet. Null at any other time, so that they are not in memory
    /// longer than needed. A new phrase for an existing vault takes effect only once it is confirmed: until then the
    /// old one still works.
    /// </summary>
    private sealed record Unconfirmed(string Words, bool Replaces);

    private Unconfirmed? _phrase;

    /// <summary>Someone has shown to have the words of this vault, by typing them in.</summary>
    private void PhraseConfirmed()
    {
        if (_settings.UnconfirmedPhrases.Remove(OpenVault.VaultId)) _settings.Save();
    }

    private void NewPhrase()
    {
        var (words, secret) = RecoveryPhrase.Generate();
        System.Security.Cryptography.CryptographicOperations.ZeroMemory(secret);
        ShowPhrase(words, replaces: true);
    }

    private void ShowPhrase(string words, bool replaces)
    {
        _phrase = new Unconfirmed(words, replaces);
        HideNotice();
        var list = words.Split(' ');
        var fingerprint = VaultSession.WithSecret(words, RecoveryPhrase.Fingerprint);

        var grid = new UniformGrid { Columns = 4, ColumnSpacing = 12, RowSpacing = 9 };
        for (var i = 0; i < list.Length; i++)
        {
            grid.Children.Add(new Border
            {
                Classes = { "word" },
                Child = new Grid
                {
                    ColumnDefinitions = new ColumnDefinitions("32,*"),
                    Children =
                    {
                        new TextBlock { Text = $"{i + 1}", Classes = { "number" }, VerticalAlignment = VerticalAlignment.Center },
                        new TextBlock { Text = list[i], Classes = { "mono" }, FontSize = 18, TextWrapping = TextWrapping.NoWrap, VerticalAlignment = VerticalAlignment.Center, [Grid.ColumnProperty] = 1 },
                    },
                },
            });
        }
        // Eight letters is the longest word there is, and none of them may be cut off.
        grid.SizeChanged += (_, e) => grid.Columns = e.NewSize.Width >= 680 ? 4 : e.NewSize.Width >= 500 ? 3 : 2;

        // Three positions, chosen once. Drawing new ones after each try would let someone guess their way past.
        var positions = RecoveryPhrase.ConfirmationPositions(3);
        var problem = Ui.Problem();
        var boxes = positions.Select(position =>
        {
            var box = Ui.Box($"Word {position + 1}");
            box.Classes.Add("word");
            return box;
        }).ToArray();

        async void Confirm()
        {
            var right = positions.Select((position, i) => (boxes[i].Text ?? "").Trim().Equals(list[position], StringComparison.OrdinalIgnoreCase));
            if (!right.All(ok => ok))
            {
                problem.Say("These are not the words you were shown. Check your copy, or look at the words again.");
                return;
            }
            problem.Say(null);
            var vault = _session.Vault!;
            if (replaces && !await Run("Setting the new phrase", _ => Task.Run(() =>
                VaultSession.WithSecret(words, secret => { Keyring.SetRecoveryPhrase(vault, secret); return true; })), Kind.Short)) return;
            _phrase = null;
            PhraseConfirmed();
            ShowFiles("");
            if (replaces) Notify("The new recovery phrase is set. The old one no longer opens this vault.");
        }

        for (var i = 0; i < boxes.Length; i++)
        {
            var next = i + 1;
            boxes[i].OnEnter(next < boxes.Length ? () => boxes[next].Focus() : Confirm);
        }

        async void Copy()
        {
            var copied = await Run("Copying", async _ =>
            {
                if (Clipboard is null) throw new ObscuraException("The clipboard is not available.");
                await Clipboard.SetTextAsync(words);
            }, Kind.Short);
            if (copied) Notify("Copied. Clear the clipboard when you have pasted it, because other programs can read it.");
        }

        async void Save()
        {
            if (await AskWhere(() => Pickers.SaveAs("Save your recovery phrase", $"obscura-recovery-{fingerprint}.txt")) is not { } target) return;
            var text =
                $"Obscura recovery phrase\nVault: {OpenVault.VaultId}\nWritten: {Ui.Date(Now())}\nCheck value: {fingerprint}\n\n" +
                string.Join('\n', list.Select((word, i) => $"{i + 1,2}. {word}")) +
                $"\n\nShort form: {VaultSession.WithSecret(words, RecoveryPhrase.ToShortCode)}\n\n" +
                "Whoever holds this can open the vault. Nobody can reset it for you.\n";
            if (await Run("Saving the phrase", _ => Task.Run(() => Outgoing.Write(target, stream => stream.Write(Enc.Utf8(text)))), Kind.Short))
            {
                Notify("Saved. Move the file away from this computer, or it is lost together with the vault.");
            }
        }

        Button[] KeepOld() => replaces ? [Ui.Button("Keep the old one", () => { _phrase = null; ShowSettings(); }, "link quiet")] : [];

        // The words, and after them the question about three of them. Never both: whoever can read the answer proves nothing
        // with it.
        void ShowWords() => Show(NextToLock(
            Ui.Row(Ui.Title(replaces ? "Your new recovery phrase" : "Your recovery phrase"), Ui.Info(
                "Why words",
                "They carry the same 256 random bits as a key file, in a form that can be copied onto paper. A misspelt word is not in the list, and two swapped ones fail a checksum, so mistakes show up when you type them and not when it is too late.",
                "It is the standard BIP-39 list. Other tools can read it back too.")),
            Ui.Muted("Write these 24 words down, in order. They open the vault if you forget the password, and they are shown only now."),
            Ui.Panel(grid.Free(), Ui.Row(
                new TextBlock { Text = "Check value", VerticalAlignment = VerticalAlignment.Center },
                new TextBlock { Text = fingerprint, Classes = { "mono" }, FontSize = 20, LetterSpacing = 2, VerticalAlignment = VerticalAlignment.Center },
                Ui.Info(
                    "What the check value is for",
                    "Type the phrase in later, and Obscura shows the same four characters if your copy is right. They give away nothing about the phrase."))),
            new Ends(
                Ui.Row(Ui.Button("Copy", Copy, "link plain"), Ui.Button("Save as a text file", Save, "link plain")),
                Ui.Row([.. KeepOld(), Ui.Button("I have written them down", ShowQuiz, iconAfter: Icons.Arrow)]))), Tab.Phrase, "words");

        void ShowQuiz()
        {
            // The same boxes each time, with what is in them, for someone who goes back to look one of the words up.
            var asked = new UniformGrid { Rows = 1, ColumnSpacing = 14 };
            foreach (var box in boxes) asked.Children.Add(Ui.Field(box.Free()));
            Show(NextToLock(
                Ui.Title("Type three of them from your copy"),
                Ui.Panel(asked, problem.Free()),
                new Ends(
                    Ui.Row(Ui.Button("Show the words again", ShowWords, "link plain", Icons.Back)),
                    Ui.Row([.. KeepOld(), Ui.Button(replaces ? "Use this phrase" : "Open the vault", Confirm, iconAfter: Icons.Arrow)]))), Tab.Phrase, "quiz");
            FocusFirst(boxes[0]);
        }

        ShowWords();
    }
}
