using System.Runtime.InteropServices;
using Avalonia;
using Avalonia.Animation;
using Avalonia.Animation.Easings;
using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Styling;
using Avalonia.VisualTree;

namespace Obscura.Desktop;

/// <summary>
/// What moves in the app, and whether anything may.
///
/// Windows has a switch for it, under Accessibility, Visual effects. Someone who has turned it off may get sick from
/// things that move, so then nothing does: pages are there at once, and the lock changes from one state to the next.
/// </summary>
internal static partial class Motion
{
    private const uint GetClientAreaAnimation = 0x1042;

    [LibraryImport("user32.dll", EntryPoint = "SystemParametersInfoW")]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static partial bool SystemParametersInfo(uint action, uint parameter, out int value, uint flags);

    /// <summary>For tests, which must not depend on how this computer is set up.</summary>
    internal static bool? Forced { get; set; }

    /// <summary>Asked each time, because the switch can be turned while the app is open.</summary>
    public static bool IsWanted => Forced
        ?? (!OperatingSystem.IsWindows() || !SystemParametersInfo(GetClientAreaAnimation, 0, out var animated, 0) || animated != 0);

    /// <summary>Quick at first and then slower, for whatever comes onto the screen.</summary>
    public static readonly Easing Out = new SplineEasing(0.16, 1, 0.3, 1);

    /// <summary>A little too far and back, for the parts of the lock.</summary>
    public static readonly Easing Spring = new SplineEasing(0.34, 1.4, 0.64, 1);

    /// <summary>Slow at both ends, for what goes to and fro.</summary>
    public static readonly Easing Sway = new SplineEasing(0.65, 0, 0.35, 1);

    /// <summary>The cards of a new page come up one after the other.</summary>
    public static void Enter(Control page)
    {
        if (!IsWanted) return;
        var nth = 0;
        foreach (var card in page.GetVisualDescendants().OfType<Border>().Where(border => border.Classes.Contains("panel")))
        {
            var rise = new Animation
            {
                Duration = TimeSpan.FromMilliseconds(320),
                Delay = TimeSpan.FromMilliseconds(65 * Math.Min(nth++, 5)),
                Easing = Out,
                FillMode = FillMode.Backward,
                Children =
                {
                    new KeyFrame { Cue = new Cue(0), Setters = { new Setter(Visual.OpacityProperty, 0.0), new Setter(TranslateTransform.YProperty, 14.0) } },
                    new KeyFrame { Cue = new Cue(1), Setters = { new Setter(Visual.OpacityProperty, 1.0), new Setter(TranslateTransform.YProperty, 0.0) } },
                },
            };
            _ = rise.RunAsync(card);
        }
    }
}
