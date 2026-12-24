using System.IO.Compression;
using Avalonia.Input;
using Obscura.Core;

namespace Obscura.UiTests;

/// <summary>
/// What people do with the app, and what goes wrong while they do it. Several of these used to close the window without
/// a word, and one of them lost the recovery phrase.
/// </summary>
internal static partial class Journeys
{
    public static readonly (string Name, Func<Driver, Task> Run)[] All =
    [
        ("first start: create a vault, write down the phrase, add a file", FirstStart),
        ("the phrase survives a failed save and is offered again when it was never confirmed", UnconfirmedPhrase),
        ("add files: open elsewhere, name too long, name taken", AddFiles),
        ("drop a folder, look around, search", DropAndLook),
        ("rename, delete, undo, trash", TidyUp),
        ("save copies: read-only target, damaged file, whole folder", SaveCopies),
        ("wrong passwords, waiting, unlock with the phrase", WrongPasswords),
        ("change the password and the phrase", ChangeKeys),
        ("key backup, export, and restore after the manifest is lost", BackupAndRestore),
        ("lock while adding, auto-lock, cancel", Interruptions),
        ("a sync conflict, a folder that goes away, a vault from a newer version", Folders),
        ("some thousands of files do not freeze the window", ManyFiles),
        ("choose with the mouse, the keyboard, the marks and the menu", Choosing),
        ("the words of a phrase have all their letters", EveryLetter),
        ("where the keyboard is can be seen everywhere", FocusIsVisible),
        ("nothing moves when the system asks for less motion", Stillness),
        ("photos, documents and counts of the whole vault", WholeVault),
        ("small pictures: turned, cut to size, damaged, huge", SmallPictures),
        ("small pictures are gone when the vault is locked, also those being made", PicturesAndLock),
        ("hidden photos show neither pictures nor names", HiddenPhotos),
        ("a look at a picture", OnePicture),
        ("two thousand photos open and scroll at once", ManyPhotos),
    ];

    private static void Expect(string what, object? expected, object? actual)
    {
        if (!Equals(expected, actual)) throw new Failed($"{what}: expected \"{expected}\", got \"{actual}\"");
    }

    private static void ExpectText(string what, string expected, string actual)
    {
        if (!actual.Contains(expected)) throw new Failed($"{what}: expected \"{expected}\" in \"{actual}\"");
    }

    private static string[] PhraseOnScreen(Driver app)
    {
        var words = app.Screen.Split(" | ").Where(word => RecoveryPhrase.Words.Contains(word)).ToArray();
        Expect("words on the screen", 24, words.Length);
        return words;
    }

    private static async Task PassQuiz(Driver app, string[] words, string button)
    {
        if (app.Find("I have written them down") is not null) await app.Click("I have written them down");
        for (var i = 1; i <= 24; i++)
        {
            if (app.HasBox($"Word {i}")) await app.Type($"Word {i}", words[i - 1]);
        }
        await app.Click(button);
    }

    // ── first start ──────────────────────────────────────────────────────────

    private static async Task FirstStart(Driver app)
    {
        await app.Start(withVault: false);
        await app.Shot("01-first-start");
        app.Pickers.Folders.Enqueue(null);
        await app.Click("Choose a folder");
        ExpectText("a dialog that is cancelled changes nothing", "Where is your vault?", app.Screen);
        app.Pickers.Folders.Enqueue(app.VaultFolder);
        await app.Click("Choose a folder");
        ExpectText("an empty folder", "Create a vault", app.Screen);
        await app.Shot("02-create");

        await app.Type("New password", "short");
        await app.Click("Create vault");
        ExpectText("a short password", "at least 8 characters", app.Screen);
        await app.Type("New password", Driver.Password);
        await app.Type("The same password again", "a long passwort");
        await app.Press(Key.Enter);
        ExpectText("a slip of the finger", "not the same", app.Screen);
        await app.Shot("03-create-mismatch");
        await app.Type("The same password again", Driver.Password);
        await app.Press(Key.Enter);

        var words = PhraseOnScreen(app);
        await app.Shot("04-phrase");
        Expect("nothing else is reachable from here", null, app.Find("Files"));
        await app.Click("I have written them down");
        Expect("whoever is asked cannot read the answer", false, app.Screen.Split(" | ").Any(RecoveryPhrase.Words.Contains));
        await app.Shot("04-phrase-question");
        await app.Click("Open the vault");
        ExpectText("an empty quiz", "These are not the words you were shown", app.Screen);
        await app.Click("Show the words again");
        Expect("they are the same", string.Join(' ', words), string.Join(' ', PhraseOnScreen(app)));
        await PassQuiz(app, words, "Open the vault");
        ExpectText("the files screen", "This folder is empty", app.Screen);
        await app.Shot("05-empty");

        app.Pickers.Opens.Enqueue([app.Disk("notes.txt", "hello")]);
        await app.Click("Add files");
        Expect("the file is listed", "notes.txt", app.Rows);
        Expect("and reported", "1 file added.", app.Notice);
        Expect("and stored", "hello", app.TextOutside("notes.txt"));
        Expect("the phrase opens the vault", true, Vault.UnlockWithRecovery(
            new FileSystemBackend(app.VaultFolder), Vault.ReadManifest(new FileSystemBackend(app.VaultFolder)), RecoveryPhrase.Decode(string.Join(' ', words))) is not null);
        Expect("the folder is remembered", app.VaultFolder, app.SavedSettings.LastFolder);
        Expect("and that the phrase is confirmed", 0, app.SavedSettings.UnconfirmedPhrases.Count);
        await app.Click("Lock");
        Expect("locked", true, app.IsLocked);
        await app.Shot("06-locked");
    }

    private static async Task UnconfirmedPhrase(Driver app)
    {
        await app.Start();
        await app.Type("New password", Driver.Password);
        await app.Press(Key.Enter);
        await app.Type("The same password again", Driver.Password);
        await app.Press(Key.Enter);
        var words = PhraseOnScreen(app);

        // Saving over a read-only file used to close the app, and the phrase was gone for good.
        var readOnly = app.Disk("phrase.txt", "something else");
        File.SetAttributes(readOnly, FileAttributes.ReadOnly);
        app.Pickers.Saves.Enqueue(readOnly);
        await app.Click("Save as a text file");
        ExpectText("the failed save", "read-only", app.Notice);
        await app.Shot("07-phrase-save-failed");
        Expect("the phrase is still there", string.Join(' ', words), string.Join(' ', PhraseOnScreen(app)));
        Expect("the file is untouched", "something else", File.ReadAllText(readOnly));

        // Next to the encrypted files it would go to the cloud with them.
        app.Pickers.Saves.Enqueue(Path.Combine(app.VaultFolder, "phrase.txt"));
        await app.Click("Save as a text file");
        ExpectText("not into the vault's folder", "inside the vault's own folder", app.Notice);
        Expect("nothing was written there", false, File.Exists(Path.Combine(app.VaultFolder, "phrase.txt")));

        var good = Path.Combine(app.Home, "phrase-2.txt");
        app.Pickers.Saves.Enqueue(good);
        await app.Click("Save as a text file");
        ExpectText("the saved file", $"24. {words[23]}", File.ReadAllText(good));

        // Closing the window now would leave a vault whose only way in is the password.
        app.Window.Close();
        await app.Settle();
        ExpectText("closing asks", "Close before the phrase is confirmed?", app.Screen);
        await app.Shot("08-close-question");
        await app.Click("Go back");
        PhraseOnScreen(app);

        // Left alone, the vault locks, and the words are not kept for later. Copying them takes a while, so not as
        // soon as elsewhere.
        app.Clock += TimeSpan.FromMinutes(14);
        app.Window.LockIfIdle();
        PhraseOnScreen(app);
        app.Clock += TimeSpan.FromMinutes(2);
        app.Window.LockIfIdle();
        await app.Settle();
        Expect("locked", true, app.IsLocked);
        app.Window.Close();
        await app.Settle();
        Expect("nothing is left that closing would lose", false, app.Window.IsVisible);
        await app.Start();
        await app.Unlock();
        ExpectText("the next unlock offers a new phrase", "no recovery phrase that you confirmed", app.Notice);
        await app.Shot("09-no-phrase-confirmed");
        await app.Click("Make a new phrase");
        var next = PhraseOnScreen(app);
        Expect("other words", false, next.SequenceEqual(words));
        await app.Click("Keep the old one");
        await app.Click("Lock");
        // The words from before were on paper after all. Typing them in proves it as well as the quiz does.
        await app.Click("Forgot the password?");
        await app.Type("Your 24 words", string.Join(' ', words));
        await app.Click("Unlock with the phrase");
        Expect("nothing is left to confirm", "", app.Notice);
        await app.Click("Lock");
        await app.Unlock();
        Expect("nor the next time", "", app.Notice);
    }

    // ── files in ─────────────────────────────────────────────────────────────

    private static async Task AddFiles(Driver app)
    {
        app.Seed(("a.txt", "the first a"));
        await app.Start();
        await app.Unlock();

        var busy = app.Disk("report.docx", "x");
        var longName = app.Disk(new string('長', 60) + ".txt", "x");
        var fine = app.Disk("fine.txt", "fine");
        using (new FileStream(busy, FileMode.Open, FileAccess.Read, FileShare.None))
        {
            app.Pickers.Opens.Enqueue([busy, longName, fine]);
            await app.Click("Add files");
        }
        Expect("the good one is added", "a.txt | fine.txt", app.Rows);
        ExpectText("the summary", "1 file added. 2 items not added:", app.Notice);
        // Only Windows keeps others out of a file that is open.
        if (OperatingSystem.IsWindows()) ExpectText("the open one", "report.docx: It is open in another program", app.Notice);
        ExpectText("the long name", "too long: 184 bytes", app.Notice);
        await app.Shot("10-added-with-problems");

        async Task AddAgain(string text, string answer)
        {
            var file = app.Disk($"{text}/a.txt", text);
            app.Pickers.Opens.Enqueue([file]);
            app.ClickNow("Add files");
            await app.Until(() => app.Find("Keep both") is not null, "the question about the name");
            if (text == "second") await app.Shot("11-name-taken");
            await app.Click(answer);
        }
        await AddAgain("second", "Keep both");
        Expect("both are there", "a.txt | a (2).txt | fine.txt", string.Join(" | ", app.Rows.Split(" | ").OrderBy(name => name.Length > 5)));
        Expect("each with its own content", "the first a, second", $"{app.TextOutside("a.txt")}, {app.TextOutside("a (2).txt")}");
        await AddAgain("third", "Skip");
        Expect("skipped", "the first a", app.TextOutside("a.txt"));
        Expect("and said", "0 files added.", app.Notice);
        await AddAgain("fourth", "Replace");
        Expect("replaced", "fourth", app.TextOutside("a.txt"));
        Expect("the old one is in the trash", "a.txt", string.Join(" | ", Trash.List(app.Outside()).Select(item => item.OriginalPath)));
        Expect("no third copy is left", false, app.Rows.Contains("(3)"));

        // Several at once: one answer for all of them.
        app.Pickers.Opens.Enqueue([app.Disk("more/a.txt", "m"), app.Disk("more/fine.txt", "m")]);
        app.ClickNow("Add files");
        await app.Until(() => app.Find("Keep both") is not null, "the question");
        await app.Tick("Do the same for the others");
        await app.Click("Keep both");
        Expect("two more", "2 files added.", app.Notice);

        // Escape in the question stops the whole thing.
        app.Pickers.Opens.Enqueue([app.Disk("last/a.txt", "l")]);
        app.ClickNow("Add files");
        await app.Until(() => app.Find("Keep both") is not null, "the question");
        await app.Press(Key.Escape);
        ExpectText("stopped", "Stopped", app.Notice);
    }

    private static async Task DropAndLook(Driver app)
    {
        app.Seed();
        await app.Start();
        await app.Unlock();
        // Two photos of one name in two folders. A web upload once stored one of them and reported two.
        app.Disk("DCIM/100/IMG_0001.JPG", "hundred");
        app.Disk("DCIM/101/IMG_0001.JPG", "hundred and one");
        app.Disk("DCIM/101/IMG_10.JPG", "ten");
        app.Disk("DCIM/101/IMG_2.JPG", "two");
        Directory.CreateDirectory(Path.Combine(app.Home, "disk", "DCIM", "empty"));
        await app.Drop(Path.Combine(app.Home, "disk", "DCIM"), app.Disk("beside.txt", "b"));
        Expect("dropped", "5 files added.", app.Notice);
        Expect("the tree is kept", "DCIM/ | beside.txt", app.Rows);
        Expect("both photos", "hundred, hundred and one", $"{app.TextOutside("DCIM/100/IMG_0001.JPG")}, {app.TextOutside("DCIM/101/IMG_0001.JPG")}");

        await app.DoubleClick("DCIM");
        Expect("the empty folder too", "100/ | 101/ | empty/", app.Rows);
        await app.Select("101");
        await app.Press(Key.Enter);
        Expect("2 comes before 10", "IMG_0001.JPG | IMG_2.JPG | IMG_10.JPG", app.Rows);
        await app.Shot("12-folder");
        await app.Press(Key.Back);
        Expect("backspace goes up", "100/ | 101/ | empty/", app.Rows);
        await app.Click("Vault");
        Expect("so does the path", "DCIM/ | beside.txt", app.Rows);

        await app.Type("Search the whole vault", "img_0001");
        await app.Press(Key.Enter);
        Expect("found in both folders", "IMG_0001.JPG | IMG_0001.JPG", app.Rows);
        Expect("and counted", "2 matches", app.Status);
        ExpectText("with their folder", "DCIM/101", app.Screen);
        await app.Shot("13-search");
        await app.Click("Back to the folder");

        // A name that another folder has as well.
        app.Outside().WriteFile("DCIM/100/IMG_7.JPG", Enc.Utf8("seven"));
        await app.Type("Search the whole vault", "img_");
        await app.Press(Key.Enter);
        await app.Select("IMG_10.JPG");
        await app.Press(Key.F2);
        await app.Type("Name", "IMG_7.JPG");
        await app.Press(Key.Enter);
        Expect("the one that was renamed, in its folder", "DCIM/101/IMG_7.JPG", app.ChosenPaths);
        await app.Click("Vault");

        await app.Click("New folder");
        await app.Shot("14-new-folder");
        await app.Type("Name", "DCIM");
        await app.Press(Key.Enter);
        ExpectText("a folder that exists", "already a folder called DCIM", app.Screen);
        await app.Type("Name", "Letters");
        await app.Press(Key.Enter);
        Expect("created", "DCIM/ | Letters/ | beside.txt", app.Rows);

        // The vault's own folder must not end up inside itself.
        await app.Drop(app.Home);
        ExpectText("left out", "It is the folder this vault is kept in", app.Notice);
    }

    // ── tidying up ───────────────────────────────────────────────────────────

    private static async Task TidyUp(Driver app)
    {
        app.Seed(("one.txt", "1"), ("two.txt", "2"), ("Photos/2026/a.jpg", "a"), ("Photos/b.jpg", "b"));
        await app.Start();
        await app.Unlock();
        await app.Select("one.txt");
        await app.Shot("15-selected");
        await app.Press(Key.F2);
        await app.Type("Name", "two.txt");
        await app.Press(Key.Enter);
        ExpectText("a taken name", "already a file called two.txt", app.Screen);
        await app.Shot("16-rename-taken");
        await app.Type("Name", "eins.txt");
        await app.Click("Rename");
        Expect("renamed", "Photos/ | eins.txt | two.txt", app.Rows);
        await app.Select("Photos");
        await app.Click("Rename");
        await app.Type("Name", "Pictures");
        await app.Press(Key.Enter);
        Expect("a folder too", "a", app.TextOutside("Pictures/2026/a.jpg"));

        await app.Select("Pictures");
        await app.Select("two.txt", add: true);
        await app.Press(Key.Delete);
        Expect("deleted together", "eins.txt", app.Rows);
        Expect("and reported", "3 files moved to the trash.", app.Notice);
        await app.Shot("17-deleted");
        await app.Click("Undo");
        Expect("undone", "Pictures/ | eins.txt | two.txt", app.Rows);
        Expect("with everything in it", "a", app.TextOutside("Pictures/2026/a.jpg"));

        await app.Select("Pictures");
        await app.Click("Delete");
        await app.Click("Trash");
        ExpectText("in the trash", "Pictures/2026/a.jpg", app.Rows);
        await app.Shot("18-trash");
        await app.Select("Pictures/b.jpg");
        await app.Click("Restore");
        Expect("restored", "Restored to Pictures/b.jpg.", app.Notice);
        await app.Select("Pictures/2026/a.jpg");
        await app.Click("Delete for good");
        ExpectText("asks first", "Delete this file for good?", app.Screen);
        await app.Shot("19-delete-for-good");
        await app.Press(Key.Enter);
        Expect("the first answer keeps it", "Pictures/2026/a.jpg", app.Rows);
        await app.Click("Delete for good");
        await app.Click("Delete for good");
        ExpectText("gone", "The trash is empty", app.Screen);
        await app.Click("Files");
        Expect("the restored one is back", "Pictures/ | eins.txt | two.txt", app.Rows);
    }

    // ── files out ────────────────────────────────────────────────────────────

    private static async Task SaveCopies(Driver app)
    {
        var vault = app.Seed(("a.txt", "precious"), ("bad.txt", "damaged"), ("CON", "a name Windows keeps for itself"), ("Folder/x.txt", "x"), ("Folder/Sub/y.txt", "y"));
        var bad = Directory.EnumerateFiles(app.VaultFolder, vault.List().First(entry => entry.Name == "bad.txt").StoredName, SearchOption.AllDirectories).Single();
        var bytes = File.ReadAllBytes(bad);
        bytes[^1] ^= 1;
        File.WriteAllBytes(bad, bytes);
        await app.Start();
        await app.Unlock();

        var target = Path.Combine(app.Home, "copy.txt");
        app.Pickers.Saves.Enqueue(target);
        await app.DoubleClick("a.txt");
        Expect("saved", "precious", File.ReadAllText(target));

        File.SetAttributes(target, FileAttributes.ReadOnly);
        app.Pickers.Saves.Enqueue(target);
        await app.Click("Save a copy");
        ExpectText("a read-only target", "read-only", app.Notice);

        File.SetAttributes(target, FileAttributes.Normal);
        await app.Select("bad.txt");
        app.Pickers.Saves.Enqueue(target);
        await app.Click("Save a copy");
        ExpectText("a damaged file", "damaged", app.Notice);
        await app.Shot("20-damaged");
        Expect("what was there before is still there", "precious", File.ReadAllText(target));
        Expect("and nothing half-written beside it", 0, Directory.GetFiles(app.Home, "*.part").Length);

        await app.Select("CON");
        app.Pickers.Saves.Enqueue(null);
        await app.Click("Save a copy");
        if (OperatingSystem.IsWindows()) Expect("a usable name is suggested", "_CON", app.Pickers.LastSuggestion);

        // Several, with a folder. Nothing that is already in the target is touched.
        var into = Path.Combine(app.Home, "out");
        Directory.CreateDirectory(into);
        File.WriteAllText(Path.Combine(into, "a.txt"), "mine");
        await app.Select("a.txt");
        await app.Select("bad.txt", add: true);
        await app.Select("Folder", add: true);
        app.Pickers.Folders.Enqueue(into);
        await app.Click("Save 3 copies");
        ExpectText("the summary", "3 files saved. 1 item not saved:\nbad.txt", app.Notice);
        Expect("the tree is there", "mine, precious, x, y", string.Join(", ",
            new[] { "a.txt", "a (2).txt", "Folder/x.txt", "Folder/Sub/y.txt" }.Select(file => File.ReadAllText(Path.Combine(into, file)))));
    }

    // ── keys ─────────────────────────────────────────────────────────────────

    private static async Task WrongPasswords(Driver app)
    {
        var created = Vault.Create(new FileSystemBackend(app.VaultFolder), Driver.Password, Driver.Fast);
        await app.Start();
        for (var i = 1; i <= 4; i++)
        {
            await app.Type("Password", $"wrong {i}");
            await app.Press(Key.Enter);
            ExpectText($"attempt {i}", "Wrong password.", app.Screen);
        }
        ExpectText("the fourth one has to wait", "Wait", string.Join(' ', app.Buttons));
        await app.Shot("21-wrong-password");
        await app.Type("Password", "wrong once more");
        await app.Press(Key.Enter);
        await app.Type("Password", Driver.Password);
        await app.Press(Key.Enter);
        Expect("even the right one", null, app.Find("Add files"));
        await app.Until(() => app.Find("Unlock") is { IsEffectivelyEnabled: true }, "the end of the wait");
        await app.Press(Key.Enter);
        ExpectText("then it opens", "This folder is empty", app.Screen);
        await app.Click("Lock");

        await app.Click("Forgot the password?");
        await app.Shot("21-forgot-password");
        await app.Type("Your 24 words", "abandon ability able");
        ExpectText("halfway", "3 of 24 words", app.Screen);
        await app.Type("Your 24 words", RecoveryPhrase.Encode(new byte[32]));
        await app.Click("Unlock with the phrase");
        ExpectText("another vault's phrase", "not the one for this vault", app.Screen);
        await app.Click("Unlock with the phrase");
        await app.Type("Your 24 words", RecoveryPhrase.Encode(created.RecoverySecret));
        await app.Click("Unlock with the phrase");
        ExpectText("the right one", "This folder is empty", app.Screen);
    }

    private static async Task ChangeKeys(Driver app)
    {
        app.Seed(("a.txt", "a"));
        await app.Start();
        await app.Unlock();
        await app.Click("Settings");
        await app.Shot("22-settings");
        await app.Type("Current password", "not it at all");
        await app.Type("New password", "caf\u00b2 \u00bd 1234");
        await app.Type("The new password again", "caf\u00b2 \u00bd 1234");
        await app.Press(Key.Enter);
        ExpectText("the wrong current one", "not the current password", app.Screen);
        for (var i = 0; i < 3; i++) await app.Click("Change the password");
        await app.Click("Change the password");
        ExpectText("trying them all takes a while here too", "Too many wrong passwords", app.Screen);
        await Task.Delay(1100);
        await app.Type("Current password", Driver.Password);
        await app.Click("Change the password");
        ExpectText("changed", "The password is changed", app.Notice);
        await app.Shot("23-password-changed");
        // NFKC turns these into plain digits. Every other client does that, and this one did not.
        Expect("it opens the vault as other clients type it", "a", app.TextOutside("a.txt", "caf2 1\u20442 1234"));

        await app.Click("Make a new phrase");
        await app.Click("Cancel");
        await app.Click("Make a new phrase");
        await app.Click("Make a new phrase");
        var words = PhraseOnScreen(app);
        await app.Click("Keep the old one");
        Expect("not set until it is confirmed", false, OpensWithPhrase(app, words));
        await app.Click("Make a new phrase");
        await app.Click("Make a new phrase");
        words = PhraseOnScreen(app);
        await PassQuiz(app, words, "Use this phrase");
        Expect("set", true, OpensWithPhrase(app, words));
        await app.Click("Lock");
        await app.Unlock("caf\u00b2 \u00bd 1234");

        // The password is forgotten and only the phrase is left. It opens the vault, and has to be enough for a new one.
        await app.Click("Lock");
        await app.Click("Forgot the password?");
        await app.Type("Your 24 words", string.Join(' ', words));
        await app.Click("Unlock with the phrase");
        await app.Click("Settings");
        await app.Click("I forgot the current password");
        await app.Type("New password", "remembered 5");
        await app.Type("The new password again", "remembered 5");
        await app.Type("Your 24 words", "abandon abandon abandon");
        await app.Click("Change the password");
        ExpectText("three words", "Type all 24 words", app.Screen);
        await app.Type("Your 24 words", RecoveryPhrase.Encode(new byte[32]));
        await app.Click("Change the password");
        ExpectText("the phrase of another vault", "not the one for this vault", app.Screen);
        Expect("changed nothing", "a", app.TextOutside("a.txt", "caf\u00b2 \u00bd 1234"));
        await app.Type("Your 24 words", string.Join(' ', words));
        await app.Click("Change the password");
        ExpectText("the right phrase", "The password is changed", app.Notice);
        Expect("the new password opens it", "a", app.TextOutside("a.txt", "remembered 5"));
    }

    private static bool OpensWithPhrase(Driver app, string[] words)
    {
        var backend = new FileSystemBackend(app.VaultFolder);
        return Vault.UnlockWithRecovery(backend, Vault.ReadManifest(backend), RecoveryPhrase.Decode(string.Join(' ', words))) is not null;
    }

    private static async Task BackupAndRestore(Driver app)
    {
        app.Seed(("a.txt", "precious"), ("Photos/b.jpg", "b"));
        await app.Start();
        await app.Unlock();
        await app.Click("Settings");
        await app.Type("Passphrase for the backup", "keep this apart");
        await app.Type("The passphrase again", "keep this apart");
        await app.Shot("33-key-backup");
        var backup = Path.Combine(app.Home, "backup.json");
        app.Pickers.Saves.Enqueue(backup);
        await app.Click("Save a key backup");
        ExpectText("saved", "Key backup saved", app.Notice);
        Expect("sealed", VaultExporter.Protection.Passphrase, VaultExporter.ProtectionOf(File.ReadAllText(backup)));

        var archive = Path.Combine(app.Home, "export.zip");
        app.Pickers.Saves.Enqueue(Path.Combine(app.VaultFolder, "sub", "export.zip"));
        await app.Click("Export everything");
        ExpectText("not into the vault's folder", "inside the vault's own folder", app.Notice);
        app.Pickers.Saves.Enqueue(archive);
        await app.Click("Export everything");
        Expect("exported", "2 files exported.", app.Notice);
        using (var zip = ZipFile.OpenRead(archive)) Expect("the archive", "Photos/ | Photos/b.jpg | a.txt", string.Join(" | ", zip.Entries.Select(entry => entry.FullName)));

        // The one file that opens everything is gone. This used to say "no vault here, create one".
        await app.Click("Lock");
        var manifest = Path.Combine(app.VaultFolder, VaultManifest.ManifestPath);
        File.Delete(manifest);
        app.Pickers.Folders.Enqueue(app.VaultFolder);
        await app.Click("Choose another folder");
        ExpectText("the missing manifest", "This vault cannot be opened", app.Screen);
        Expect("no way to create one over it", null, app.Find("Create vault"));
        await app.Shot("24-manifest-missing");
        await app.Click("Restore from a key backup");
        app.Pickers.Opens.Enqueue([archive]);
        await app.Click("Choose the key backup");
        ExpectText("some other file", "not an Obscura key backup", app.Notice);
        app.Pickers.Opens.Enqueue([backup]);
        await app.Click("Choose the key backup");
        await app.Shot("25-restore");
        await app.Type("Passphrase of the key backup", "keep it apart");
        await app.Type("Password of the vault", Driver.Password);
        await app.Press(Key.Enter);
        ExpectText("the wrong passphrase", "does not open this key backup", app.Notice);
        await app.Type("Passphrase of the key backup", "keep this apart");
        await app.Type("Password of the vault", "wrong password");
        await app.Press(Key.Enter);
        ExpectText("the wrong password", "Wrong password. Nothing was changed.", app.Screen);
        Expect("nothing was written", false, File.Exists(manifest));
        await app.Type("Password of the vault", Driver.Password);
        await app.Click("Restore and unlock");
        ExpectText("restored", "The vault is restored", app.Notice);
        Expect("with its files", "Photos/ | a.txt", app.Rows);
        Expect("for every client", "precious", app.TextOutside("a.txt"));
    }

    // ── interruptions ────────────────────────────────────────────────────────

    private static async Task Interruptions(Driver app)
    {
        app.Seed(("kept.txt", "kept"));
        await app.Start();
        await app.Unlock();
        var large = app.Disk("large.bin");
        using (var file = File.OpenWrite(large)) file.SetLength(20_000_000);
        int Stored() => Directory.GetFiles(app.VaultFolder, "*", SearchOption.AllDirectories).Length;
        var before = Stored();

        // Start adding and stop the world in the middle of the large file.
        void AddAndHold(params string[] files)
        {
            app.Hold = true;
            app.Pickers.Opens.Enqueue(files);
            app.ClickNow("Add files");
        }

        AddAndHold(large);
        app.ClickNow("Settings");
        app.ClickNow("New folder", evenIfOff: true);
        app.Find("New folder")!.Focus();
        app.PressNow(Key.Enter);
        await app.Until(() => app.Progress > 0, "some progress");
        Expect("no other screen and no dialog meanwhile", true, app.Shows("kept.txt") && app.Find("Create") is null);
        await app.Shot("26-adding");
        app.Clock += TimeSpan.FromHours(1);
        app.Window.LockIfIdle();
        ExpectText("nobody touches the mouse during a long copy", "kept.txt", app.Screen);
        app.ClickNow("Cancel");
        app.Hold = false;
        await app.Settle();
        ExpectText("cancelled", "Stopped", app.Notice);
        Expect("nothing was stored", before, Stored());

        // Closing the window asks, and going back goes on.
        AddAndHold(large);
        await app.Until(() => app.Progress > 0, "some progress");
        app.Window.Close();
        await app.Until(() => app.Find("Stop and close") is not null, "the question");
        ExpectText("closing asks", "Adding 1 of 1 file. What is finished is kept.", app.Screen);
        await app.Shot("35-close-while-adding");
        app.ClickNow("Go back");
        await app.Until(() => app.Find("Stop and close") is null, "the end of the question");
        app.ClickNow("Lock");
        await app.Until(() => app.IsLocked, "the lock, while the copy still stands");
        app.Hold = false;
        await app.Settle();
        ExpectText("it says what that means", "was not stored", app.Notice);
        Expect("with nothing about the folder left in the window", "", app.Status);
        await app.Shot("27-locked-while-adding");
        Expect("nothing was stored", before, Stored());
        await app.Unlock();
        Expect("the rest is as before", "kept.txt", app.Rows);

        // Locking the computer lets it finish. An export that ran for an hour is worth the last minute.
        AddAndHold(app.Disk("small.txt", "small"), large);
        await app.Until(() => app.IsBusy, "the work");
        app.Window.LockWithComputer();
        Expect("not yet", true, app.Shows("kept.txt"));
        app.Hold = false;
        await app.Until(() => app.IsLocked, "the lock after the work");
        await app.Settle();
        Expect("and says both", "2 files added. The computer was locked, so the vault is too.", app.Notice);
        Expect("all of it is there", 20_000_000L, app.Outside().SizeOf("large.bin"));
        await app.Unlock();
        await app.Select("large.bin");
        await app.Press(Key.Delete);

        app.Clock += TimeSpan.FromMinutes(9);
        app.Window.LockIfIdle();
        await app.Settle();
        Expect("nine minutes are not ten", "kept.txt | small.txt", app.Rows);
        await app.Press(Key.Down);
        app.Clock += TimeSpan.FromMinutes(9);
        app.Window.LockIfIdle();
        await app.Settle();
        Expect("a key starts them over", "kept.txt | small.txt", app.Rows);
        app.Clock += TimeSpan.FromMinutes(2);
        app.Window.LockIfIdle();
        await app.Settle();
        ExpectText("then it locks", "Locked after 10 minutes without use", app.Notice);
        Expect("and the names are off the screen", false, app.Shows("kept.txt"));

        // Someone who walks away from an open file dialog, or from a question, has walked away.
        await app.Unlock();
        app.Pickers.Open = new TaskCompletionSource();
        app.Pickers.Opens.Enqueue([app.Disk("late.txt", "late")]);
        app.ClickNow("Add files");
        await Task.Delay(50);
        app.Clock += TimeSpan.FromMinutes(11);
        app.Window.LockIfIdle();
        await app.Until(() => app.IsLocked, "the lock behind the dialog");
        app.Pickers.Open.SetResult();
        app.Pickers.Open = null;
        await app.Settle();
        ExpectText("the late answer changes nothing", "Locked after 10 minutes without use", app.Notice);
        await app.Unlock();
        Expect("nothing was added", "kept.txt | small.txt", app.Rows);
        app.Pickers.Opens.Enqueue([app.Disk("again/kept.txt", "again")]);
        app.ClickNow("Add files");
        await app.Until(() => app.Find("Keep both") is not null, "the question");
        app.Clock += TimeSpan.FromMinutes(11);
        app.Window.LockIfIdle();
        await app.Settle();
        Expect("locked behind the question", true, app.IsLocked);

        await app.Unlock();
        await app.Click("Settings");
        await app.Choose("Lock after", "Never");
        await app.Shot("34-lock-timer");
        await app.Click("Files");
        app.Clock += TimeSpan.FromDays(1);
        app.Window.LockIfIdle();
        await app.Settle();
        Expect("never means never", "kept.txt | small.txt", app.Rows);
    }

    // ── folders that are not what they were ──────────────────────────────────

    private static async Task Folders(Driver app)
    {
        var vault = app.Seed(("a.txt", "a"), ("Sub/b.txt", "b"));
        var stored = Directory.EnumerateFiles(app.VaultFolder, vault.List("Sub").Single().StoredName, SearchOption.AllDirectories).Single();
        File.Copy(stored, stored.Replace(".obs", "-DESKTOP-AB12.obs"));
        var unfinished = Path.Combine(Path.GetDirectoryName(stored)!, ".tmp-0123456789abcdef.tmp");
        File.WriteAllText(unfinished, "half of a video");
        File.SetLastWriteTimeUtc(unfinished, DateTime.UtcNow.AddDays(-2));
        await app.Start();
        await app.Unlock();
        await app.Until(() => !File.Exists(unfinished), "the end of what a crash left behind");
        // This closed the app: one name that does not decrypt, left there by a sync tool.
        await app.DoubleClick("Sub");
        Expect("the folder opens", "b.txt", app.Rows);
        ExpectText("and says so", "1 item could not be read", app.Screen);
        await app.Click("i");
        ExpectText("with the name it has on the disk", "-DESKTOP-AB12.obs", app.PopupText);
        await app.Shot("28-conflict-named");
        await app.Press(Key.Escape);
        Expect("escape closes it", "", app.PopupText);
        await app.Shot("28-conflict");

        var away = app.VaultFolder + "-moved";
        Directory.Move(app.VaultFolder, away);
        app.Pickers.Opens.Enqueue([app.Disk("new.txt", "n")]);
        await app.Click("Add files");
        ExpectText("the folder has gone", "The vault folder is not there any more", app.Notice);
        Expect("and the vault is locked", true, app.IsLocked);
        Expect("it was not made again", false, Directory.Exists(app.VaultFolder));
        await app.Shot("29-folder-gone");
        await app.Type("Password", Driver.Password);
        await app.Press(Key.Enter);
        ExpectText("unlocking says the same", "not there any more", app.Notice);
        Directory.Move(away, app.VaultFolder);
        await app.Unlock();
        Expect("put back, it goes on", "Sub/ | a.txt", app.Rows);

        await app.Click("Lock");
        var manifest = Path.Combine(app.VaultFolder, VaultManifest.ManifestPath);
        File.WriteAllText(manifest, File.ReadAllText(manifest).Replace("\"version\": 1", "\"version\": 2"));
        app.Pickers.Folders.Enqueue(app.VaultFolder);
        await app.Click("Choose another folder");
        ExpectText("a newer vault", "This vault needs a newer Obscura", app.Screen);
        await app.Shot("30-newer");

        // A start with a folder that is not there says so and offers to choose.
        app.Settings.LastFolder = Path.Combine(app.Home, "usb-stick");
        app.Window.Close();
        await app.Start(withVault: false);
        ExpectText("the remembered folder is missing", "not there any more", app.Notice);
        ExpectText("and another can be chosen", "Where is your vault?", app.Screen);
        await app.Shot("31-folder-missing-at-start");
        Directory.Move(app.VaultFolder, Path.Combine(app.Home, "usb-stick"));
        await app.Click("Try again");
        ExpectText("plugged in", "This vault needs a newer Obscura", app.Screen);
    }

    private static async Task ManyFiles(Driver app)
    {
        var vault = app.Seed(("Small/one.txt", "1"));
        Parallel.For(0, 4000, i => vault.WriteFile($"Large/{i:D5}.txt", Enc.Utf8("x")));
        await app.Start();
        await app.Unlock();
        var frozen = await app.LongestFreeze(async () =>
        {
            await app.DoubleClick("Large");
            await app.Click("Vault");
            await app.DoubleClick("Small");
        });
        Expect("the small folder", "one.txt", app.Rows);
        if (frozen > 700) throw new Failed($"the window was frozen for {frozen} ms");
        await app.Click("Vault");
        await app.DoubleClick("Large");
        Expect("all of them", 4000, app.Rows.Split(" | ").Length);
        await app.Shot("32-many");

        // The list goes down to the end of the page, also when the window grows, and what happened is said under it.
        double Left() => app.Window.ClientSize.Height - app.ListHeight;
        var (height, left) = (app.Window.Height, Left());
        if (left > 330) throw new Failed($"the list leaves {left} of the window empty");
        foreach (var more in new[] { 150, -40, 90, 0 })
        {
            app.Window.Height = height + more;
            await app.Settle();
            Expect($"as high as the window has room, {more} more than before", left, Left());
        }
        await app.Select("00002.txt");
        await app.Press(Key.Delete);
        Expect("one less", "1 file moved to the trash.", app.Notice);
        await app.Shot("33-many-and-a-notice");
    }
}
