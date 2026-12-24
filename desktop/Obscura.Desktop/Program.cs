using System.Globalization;
using Avalonia;

namespace Obscura.Desktop;

internal static class Program
{
    [STAThread]
    public static void Main(string[] args)
    {
        // The interface is in English, and what is written to a vault or a file must not depend on where it was
        // written. Each such place names its culture; this covers the one that someone forgets.
        CultureInfo.DefaultThreadCurrentCulture = CultureInfo.CurrentCulture = CultureInfo.InvariantCulture;
        BuildAvaloniaApp().StartWithClassicDesktopLifetime(args);
    }

    public static AppBuilder BuildAvaloniaApp() =>
        AppBuilder.Configure<App>()
            .UsePlatformDetect()
            .WithInterFont()
            .LogToTrace();
}
