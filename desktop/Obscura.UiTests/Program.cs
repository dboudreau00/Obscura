using System.Diagnostics;
using Avalonia;
using Avalonia.Headless;
using Avalonia.Media;
using Avalonia.Threading;
using Obscura.Desktop;
using Obscura.UiTests;

// The desktop app from the first start to a restored vault, in its real window and without a display.
//
//   Obscura.UiTests                      every scenario
//   Obscura.UiTests <word>               the scenarios with this word in their name
//   Obscura.UiTests --shots <folder>     and a picture of every screen
//   Obscura.UiTests --size 720x560       in a window of this size
//   Obscura.UiTests --scale 2            with this many pixels for each unit of length
//   Obscura.UiTests --wide               with a wide face for all text, as on a system without the usual ones
//   Obscura.UiTests --still              for someone whose system asks for less motion
//   Obscura.UiTests --icon <file.ico>    draw the app icon and do nothing else
//   Obscura.UiTests --tour <content> <vault folder> --shots <folder>
//                                        a picture of every page and state, of a vault made from the files in a folder

AppBuilder.Configure<App>()
    .UseSkia()
    .UseHarfBuzz()
    .UseHeadless(new AvaloniaHeadlessPlatformOptions { UseHeadlessDrawing = false })
    .WithInterFont()
    .SetupWithoutStarting();

var options = args.ToList();
if (options.IndexOf("--icon") is >= 0 and var icon)
{
    Icon.Write(options[icon + 1]);
    return 0;
}
if (options.IndexOf("--shots") is >= 0 and var shots)
{
    Driver.Shots = options[shots + 1];
    options.RemoveRange(shots, 2);
}

if (options.IndexOf("--size") is >= 0 and var size)
{
    Driver.Size = Size.Parse(options[size + 1].Replace('x', ','));
    options.RemoveRange(size, 2);
}

if (options.IndexOf("--scale") is >= 0 and var scale)
{
    Driver.Scale = double.Parse(options[scale + 1], System.Globalization.CultureInfo.InvariantCulture);
    options.RemoveRange(scale, 2);
}
if (options.Remove("--still")) Motion.Forced = false;
if (options.Remove("--wide"))
{
    // Another system has other faces, and the ones there are often wider.
    foreach (var name in new[] { "Serif", "Sans", "Mono" }) Application.Current!.Resources[name] = new FontFamily("Verdana");
}

var tour = options.IndexOf("--tour") is >= 0 and var at ? (Content: options[at + 1], Folder: options[at + 2]) : default;

var failed = 0;
using var finished = new CancellationTokenSource();
Dispatcher.UIThread.Post(async () =>
{
    var watch = Stopwatch.StartNew();
    if (tour.Content is not null)
    {
        await Tour.Run(tour.Content, tour.Folder);
        finished.Cancel();
        return;
    }
    foreach (var (name, run) in Journeys.All.Where(journey => options.TrueForAll(word => journey.Name.Contains(word, StringComparison.OrdinalIgnoreCase))))
    {
        var from = watch.Elapsed;
        var problem = await Run(run);
        Console.WriteLine($"  {(problem is null ? "PASS" : "FAIL")}  {name} ({(watch.Elapsed - from).TotalSeconds:0.0} s){(problem is null ? "" : $"\n        {problem}")}");
        if (problem is not null) failed++;
    }
    Console.WriteLine($"\n{(failed == 0 ? "every journey reached its end" : $"{failed} of {Journeys.All.Length} failed")}, {watch.Elapsed.TotalSeconds:0} s");
    finished.Cancel();
});
Dispatcher.UIThread.MainLoop(finished.Token);
return failed == 0 ? 0 : 1;

static async Task<string?> Run(Func<Driver, Task> journey)
{
    var driver = new Driver();
    try
    {
        await journey(driver);
        return null;
    }
    catch (Failed error)
    {
        await driver.Shot("failed");
        return error.Message;
    }
    catch (Exception error)
    {
        return error.ToString();
    }
    finally
    {
        driver.Dispose();
    }
}
