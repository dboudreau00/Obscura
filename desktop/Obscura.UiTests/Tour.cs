using Avalonia.Input;
using Obscura.Core;

namespace Obscura.UiTests;

/// <summary>
/// Takes a picture of every page and state of the app, for looking at them side by side and for the README.
///
/// The vault is made from a folder of files, which keep their dates. Give it invented ones, and a place for the vault
/// that says nothing about this computer: its path is on some of the pictures.
/// </summary>
internal static class Tour
{
    public static async Task Run(string content, string folder)
    {
        using var app = new Driver { VaultFolder = folder };
        await FirstStart(app);
        await Closed(app, content);
        await Files(app);
        await WholeVault(app);
        await Settings(app);
        await Trouble(app);
    }

    /// <summary>Put a tree of files into a vault. Each keeps the date it has, which a vault takes from the disk.</summary>
    private static void Fill(Vault vault, string content, string folder)
    {
        foreach (var file in new DirectoryInfo(content).EnumerateFiles("*", SearchOption.AllDirectories).OrderBy(file => file.LastWriteTimeUtc))
        {
            var path = Path.GetRelativePath(content, file.FullName).Replace('\\', '/');
            vault.WriteFile(path, File.ReadAllBytes(file.FullName));
            var slash = path.LastIndexOf('/');
            var name = vault.List(slash < 0 ? "" : path[..slash]).First(entry => entry.Name == path[(slash + 1)..]).StoredName;
            File.SetLastWriteTimeUtc(Directory.EnumerateFiles(folder, name, SearchOption.AllDirectories).Single(), file.LastWriteTimeUtc);
        }
    }

    private static async Task FirstStart(Driver app)
    {
        Directory.CreateDirectory(app.VaultFolder);
        await app.Start(withVault: false);
        await app.Picture("folder");
        app.Pickers.Folders.Enqueue(app.VaultFolder);
        await app.Click("Choose a folder");
        await app.Picture("create");
        await app.Type("New password", Driver.Password);
        await app.Type("The same password again", "a long passwort");
        await app.Press(Key.Enter);
        await app.Picture("create-problem");
        await app.Type("The same password again", Driver.Password);
        await app.Press(Key.Enter);
        var words = app.Screen.Split(" | ").Where(word => RecoveryPhrase.Words.Contains(word)).ToArray();
        await app.Picture("phrase");
        await app.Click("I have written them down");
        await app.Picture("phrase-question");
        await app.Click("Open the vault");
        await app.Picture("phrase-question-problem");
        foreach (var i in Enumerable.Range(1, 24).Where(i => app.HasBox($"Word {i}"))) await app.Type($"Word {i}", words[i - 1]);
        await app.Click("Open the vault");
        await app.Picture("files-empty-vault");
        app.Window.Close();
        await app.Settle();
        Directory.Delete(app.VaultFolder, recursive: true);
    }

    private static async Task Closed(Driver app, string content)
    {
        Directory.CreateDirectory(app.VaultFolder);
        // Slow enough to unlock that the lock can be seen working.
        var created = Vault.Create(new FileSystemBackend(app.VaultFolder), Driver.Password, new Argon2Profile(262_144, 6, 1));
        Fill(created.Vault, content, app.VaultFolder);
        await app.Start();
        await app.Picture("unlock");
        await app.Type("Password", "not this one");
        app.PressNow(Key.Enter);
        await Task.Delay(700);
        await app.Picture("unlock-working", settled: false);
        await app.Settle();
        await app.Picture("unlock-problem");
        await app.Click("Forgot the password?");
        await app.Type("Your 24 words", RecoveryPhrase.Encode(created.RecoverySecret));
        await app.Picture("unlock-phrase");
        await app.Click("Use the password");
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip");
        await app.Pictures();
        app.Clock = new DateTimeOffset(DateTime.Now.Year, 12, 21, 10, 0, 0, TimeSpan.Zero);
    }

    private static async Task Files(Driver app)
    {
        await app.Picture("files");
        await app.Picture("files-mouse-on-photo", under: app.PhotoLine("Cabin.jpg"));
        await app.Picture("files-mouse-on-line", under: app.LineOf("Lease.pdf"));
        await app.Picture("files-mouse-on-button", under: app.Find("Add files"));
        await app.Picture("files-mouse-on-second", under: app.Find("New folder"));
        await app.SelectPhoto("Stillwater.jpg");
        await app.Picture("files-photo-chosen");
        await app.Select("Lease.pdf");
        await app.Mark("Kitchen plan.pdf");
        await app.Picture("files-several-chosen");
        await app.Menu("Lease.pdf", null, byDots: true);
        await app.Picture("files-menu");
        await app.Press(Key.Escape);
        await app.Select("Records");
        await app.Press(Key.Tab, RawInputModifiers.Shift);
        await app.Picture("files-keyboard");

        await app.DoubleClick("Records");
        await app.Picture("folder");
        await app.Type("Search the whole vault", "plan");
        await app.Press(Key.Enter);
        await app.Picture("search");
        await app.Type("Search the whole vault", "tractor");
        await app.Press(Key.Enter);
        await app.Picture("search-nothing");
        await app.Click("Back to the folder");
        await app.Click("Vault");
        await app.Pictures();

        await app.Click("New folder");
        await app.Type("Name", "Letters");
        await app.Picture("new-folder");
        await app.Press(Key.Enter);
        await app.DoubleClick("Letters");
        await app.Picture("folder-empty");
        await app.Click("Vault");
        await app.Select("Letters");
        await app.Press(Key.Delete);

        app.Hold = true;
        app.Pickers.Opens.Enqueue([app.Disk("Trip.mp4"), app.Disk("Receipt.pdf", "x")]);
        using (var large = File.OpenWrite(app.Disk("Trip.mp4"))) large.SetLength(6_000_000);
        app.ClickNow("Add files");
        await app.Until(() => app.Progress > 0, "some progress");
        await app.Picture("adding", settled: false);
        app.Window.Close();
        await app.Picture("adding-close", settled: false);
        app.ClickNow("Go back");
        app.Hold = false;
        await app.Until(() => app.Find("Keep both") is not null, "the question about the name");
        await app.Picture("name-taken", settled: false);
        await app.Click("Skip");
        await app.Select("Trip.mp4");
        await app.Press(Key.Delete);
        await app.Picture("notice-undo");
        app.Pickers.Opens.Enqueue([app.Disk(new string('x', 200) + ".pdf", "x"), app.Disk(new string('y', 190) + ".pdf", "x")]);
        await app.Click("Add files");
        await app.Picture("notice-problem");
        await app.Click("Close");
        await app.Click("Hide photos");
        await app.Picture("files-hidden");
        await app.Click("Photos");
        await app.Picture("photos-hidden");
        await app.Click("Show photos");
    }

    private static async Task WholeVault(Driver app)
    {
        await app.Pictures();
        await app.Picture("photos");
        await app.Mark("Cabin.jpg");
        await app.Mark("First snow.jpg");
        await app.Pictures();
        await app.Picture("photos-chosen");
        await app.DoubleClick("North ridge.jpg");
        await app.Until(() => app.Viewed is not null, "the picture");
        await app.Picture("picture");
        await app.Press(Key.Escape);
        await app.Click("Documents");
        await app.Picture("documents");
        await app.Select("Receipt.pdf");
        await app.Press(Key.Delete);
        await app.Click("Trash");
        await app.Picture("trash");
        await app.Select("Receipt.pdf");
        await app.Picture("trash-chosen");
        await app.Click("Delete for good");
        await app.Picture("delete-for-good");
        await app.Click("Keep");
        await app.Click("Restore");
        await app.Click("Empty the trash");
        await app.Click("Delete for good");
        await app.Picture("trash-empty");
        await app.Click("Close");
    }

    private static async Task Settings(Driver app)
    {
        await app.Click("Settings");
        await app.Picture("settings");
        app.BubbleNow("What a new password does not do");
        await app.Picture("settings-info");
        await app.Press(Key.Escape);
        await app.Click("I forgot the current password");
        await app.Type("Your 24 words", "abandon ability able");
        await app.Click("Change the password");
        await app.Picture("settings-forgot");
        await app.Pick("Leave it open");
        await app.Choose("Lock after", "30 minutes");
        app.ScrollTo("Lock and choose another folder");
        await app.Picture("settings-lower");
        await app.Unfold("Lock after");
        await app.Picture("settings-lock-after");
        await app.Press(Key.Escape);
        await app.Click("Make a new phrase");
        await app.Picture("new-phrase-question");
        await app.Click("Make a new phrase");
        await app.Picture("new-phrase");
        await app.Click("Keep the old one");
        await app.Click("Lock");
    }

    private static async Task Trouble(Driver app)
    {
        var manifest = Path.Combine(app.VaultFolder, VaultManifest.ManifestPath);
        var good = File.ReadAllText(manifest);
        var backup = VaultExporter.KeyBackup(app.Outside());
        async Task Again()
        {
            app.Pickers.Folders.Enqueue(app.VaultFolder);
            await app.Click("Choose another folder");
        }
        File.Delete(manifest);
        await Again();
        await app.Picture("cannot-be-opened");
        await app.Click("Restore from a key backup");
        await app.Picture("restore");
        app.Pickers.Opens.Enqueue([app.Disk("obscura-key-backup.json", backup)]);
        await app.Click("Choose the key backup");
        await app.Type("Password of the vault", "not this one");
        await app.Press(Key.Enter);
        await app.Picture("restore-problem");
        File.WriteAllText(manifest, good.Replace("\"version\": 1", "\"version\": 2"));
        await app.Click("Back");
        await app.Picture("newer");
        File.WriteAllText(manifest, good);
        await Again();
        Directory.Move(app.VaultFolder, app.VaultFolder + " (away)");
        await app.Type("Password", Driver.Password);
        await app.Press(Key.Enter);
        await app.Picture("folder-gone");
        Directory.Move(app.VaultFolder + " (away)", app.VaultFolder);
        app.Window.LockWithComputer();
    }
}
