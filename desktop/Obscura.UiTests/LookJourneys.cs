using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Media;
using Avalonia.VisualTree;
using Obscura.Core;
using Obscura.Desktop;

namespace Obscura.UiTests;

/// <summary>What has to hold for the look of every page, whatever is on it.</summary>
internal static partial class Journeys
{
    /// <summary>
    /// The widest words of the list in the usual typefaces, in an order that has a right check value. No vault has this phrase.
    /// The phone draws the same ones.
    /// </summary>
    private const string WidestWords =
        "tomorrow daughter language champion mushroom cinnamon congress exchange cupboard kangaroo announce decrease " +
        "response mechanic mountain remember resemble envelope sentence document december hedgehog purchase mosquito";

    /// <summary>They are copied by hand. One that is cut off looks like a word, and the copy opens nothing.</summary>
    private static async Task EveryLetter(Driver app)
    {
        app.Seed();
        await app.Start();
        await app.Unlock();
        var resources = Application.Current!.Resources;
        var usual = resources["Mono"];
        var size = app.Window.ClientSize;
        try
        {
            // The usual face, a wide one as on a system without it, and one that is wider still.
            foreach (var face in new[] { usual, new FontFamily("Verdana"), new FontFamily("Arial Black") })
            {
                resources["Mono"] = face;
                foreach (var (width, height) in new[] { (720, 560), (800, 600), (960, 640), (1100, 720), (1600, 900) })
                {
                    (app.Window.Width, app.Window.Height) = (width, height);
                    app.Window.ShowPhrase(WidestWords, replaces: true);
                    await app.Settle();
                    foreach (var word in WidestWords.Split(' ')) Expect($"{word} in {face} at {width}", (1, false), app.Drawn(word));
                    var secret = RecoveryPhrase.Decode(WidestWords);
                    Expect($"the check value in {face} at {width}", (1, false), app.Drawn(RecoveryPhrase.Fingerprint(secret)));
                    app.ExpectWholeTexts($"the page with the words in {face} at {width}");
                }
            }
        }
        finally
        {
            resources["Mono"] = usual;
            (app.Window.Width, app.Window.Height) = (size.Width, size.Height);
        }
    }

    private static async Task FocusIsVisible(Driver app)
    {
        var vault = app.Seed(("a.txt", "a"), ("b.txt", "b"), ("Folder/c.txt", "c"), ("old.txt", "o"));
        vault.WriteFile("Folder/1.jpg", Png());
        Trash.Move(vault, "old.txt");
        await app.Start();

        // Once around with the Tab key, until it is back where it was.
        async Task Around(string page, params string[] mustPass)
        {
            var seen = new List<Control>();
            var names = new List<string>();
            while (seen.Count < 60)
            {
                await app.Press(Key.Tab);
                if (seen.Contains(app.Focused)) break;
                seen.Add(app.Focused);
                names.Add(Driver.Describe(app.Focused));
                if (!app.ShowsFocus())
                {
                    await app.Shot("50-no-focus");
                    throw new Failed($"{page}: nothing shows that {names[^1]} has the keyboard");
                }
            }
            foreach (var name in mustPass)
            {
                if (!names.Exists(passed => passed.Contains($"\"{name}\""))) throw new Failed($"{page}: the Tab key never comes to \"{name}\", only to {string.Join(", ", names)}");
            }
        }

        await Around("unlock", "Password", "Unlock", "Forgot the password?", "Choose another folder", "Restore from a key backup");
        await app.Unlock();
        await app.Until(() => app.Latest is not null, "the strip");
        await app.Select("a.txt");
        await Around("files", "Files", "Settings", "Lock", "Search the whole vault", "Add files", "View all", "1.jpg", "Save a copy", "Folder, folder", "a.txt");
        await app.Click("Photos");
        await Around("photos", "Hide photos", "1.jpg");
        await app.Click("Documents");
        await Around("documents", "c.txt");
        await app.Click("Trash");
        await Around("trash", "Empty the trash", "old.txt");
        await app.Click("Settings");
        await Around("settings", "Current password", "Change the password", "Make a new phrase", "Save a key backup", "Export everything", "Lock after");
        await app.Click("Make a new phrase");
        await Around("a question", "Make a new phrase", "Cancel");
        await app.Click("Make a new phrase");
        await Around("the phrase", "Copy", "Keep the old one", "I have written them down");
    }

    private static async Task Stillness(Driver app)
    {
        app.Seed(("a.txt", "a"));
        Motion.Forced = false;
        try
        {
            await app.Start();
            LockMark Mark() => app.Window.GetVisualDescendants().OfType<LockMark>().Single(mark => mark.IsEffectivelyVisible);
            Expect("the page is there at once", 1.0, app.Window.FindControl<ContentControl>("Screen")!.Opacity);
            foreach (var state in new[] { LockState.Working, LockState.Denied, LockState.Unlocked, LockState.Locked })
            {
                Mark().State = state;
                Expect($"{state} is a picture and no movement", false, Mark().IsMoving);
            }
            await app.Type("Password", "not this one");
            await app.Press(Key.Enter);
            Expect("refused", (LockState.Denied, false), (Mark().State, Mark().IsMoving));
            await app.Unlock();
            Expect("open", (LockState.Unlocked, false), (Mark().State, Mark().IsMoving));
            Expect("no page fades in", 1.0, app.Window.FindControl<ContentControl>("Screen")!.Opacity);
            await app.Shot("51-still");
        }
        finally
        {
            Motion.Forced = true;
        }

        // And where nobody asked for that, it moves, and comes to rest when it is done.
        await app.Click("Lock");
        var lockMark = app.Window.GetVisualDescendants().OfType<LockMark>().Single(mark => mark.IsEffectivelyVisible);
        lockMark.State = LockState.Working;
        await Task.Delay(400);
        Expect("it works for as long as it takes", true, lockMark.IsMoving);
        lockMark.State = LockState.Locked;
        Expect("on its way back", true, lockMark.IsMoving);
        await app.Until(() => !lockMark.IsMoving, "the end of the movement");
        await app.Until(() => !lockMark.IsRepainted, "the end of the painting");
        await app.Unlock();
        await Task.Delay(1200);
        Expect("an open vault costs nothing while nobody does anything", false,
            app.Window.GetVisualDescendants().OfType<LockMark>().Any(mark => mark.IsRepainted));
    }
}
