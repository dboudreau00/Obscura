using Avalonia.Media;

namespace Obscura.Desktop;

/// <summary>
/// Dark and gold, the same values as the web console and the Android app.
///
/// The palette is warm on purpose. Security tools default to blue-grey, which reads as
/// institutional; this one holds someone's photographs, and gold on near-black reads as a safe
/// rather than an admin panel.
///
/// Gold is the only accent and it is rationed: one filled gold button per page, which is the answer
/// to "what now". What the screens are made of is in App.axaml; here is what is drawn by hand.
/// </summary>
internal static class Palette
{
    public static readonly Color Ink950 = Color.Parse("#07070A");

    public static readonly Color Gold = Color.Parse("#E3B23C");
    public static readonly Color GoldBright = Color.Parse("#F5D181");
    public static readonly Color GoldPale = Color.Parse("#FBEEC9");
    public static readonly Color GoldDeep = Color.Parse("#B8892A");
    public static readonly Color GoldShadow = Color.Parse("#6B4D13");

    public static readonly Color Danger = Color.Parse("#FF9297");

    // The case of the lock.
    public static readonly Color CaseLight = Color.Parse("#241D0E");
    public static readonly Color Case = Color.Parse("#161208");
    public static readonly Color CaseDark = Color.Parse("#0D0B06");
}
