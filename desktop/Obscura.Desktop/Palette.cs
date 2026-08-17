using Avalonia.Media;

namespace Obscura.Desktop;

/// <summary>
/// Dark and gold, the same values as the web console and the Android app.
///
/// The palette is warm on purpose. Security tools default to blue-grey, which reads as
/// institutional; this one holds someone's photographs, and gold on near-black reads as a safe
/// rather than an admin panel.
///
/// Gold is the only accent and it is rationed: it marks the thing you can act on, so a window
/// showing two gold elements is telling you there are two answers to "what now". Kept in C# rather
/// than only in XAML so the drawn lock mark and the styled controls cannot drift apart.
/// </summary>
internal static class Palette
{
    public static readonly Color Ink950 = Color.Parse("#07070A");
    public static readonly Color Ink900 = Color.Parse("#0B0B0F");
    public static readonly Color Ink850 = Color.Parse("#101016");
    public static readonly Color Ink800 = Color.Parse("#15151D");
    public static readonly Color Ink750 = Color.Parse("#1B1B25");
    public static readonly Color Line = Color.Parse("#2A2A36");

    public static readonly Color Gold = Color.Parse("#E3B23C");
    public static readonly Color GoldBright = Color.Parse("#F5D181");
    public static readonly Color GoldPale = Color.Parse("#FBEEC9");
    public static readonly Color GoldDeep = Color.Parse("#B8892A");
    public static readonly Color GoldShadow = Color.Parse("#6B4D13");

    public static readonly Color Text = Color.Parse("#F4EFE4");
    public static readonly Color TextDim = Color.Parse("#B6AE9C");
    public static readonly Color TextFaint = Color.Parse("#7D7768");

    public static readonly Color Bad = Color.Parse("#E56B73");
    public static readonly Color Good = Color.Parse("#86C98D");
    public static readonly Color Warn = Color.Parse("#E0A54A");
}
