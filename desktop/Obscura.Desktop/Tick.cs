using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.VisualTree;

namespace Obscura.Desktop;

/// <summary>
/// The round mark on a line or a photo. It adds it to what is chosen or takes it out again, without a key held down.
///
/// Not a stop for the keyboard and not something a screen reader has to read out: the line itself says whether it is
/// chosen, and Ctrl and Space do the same as this.
/// </summary>
internal sealed class Tick : Button
{
    protected override Type StyleKeyOverride => typeof(Button);

    public Tick()
    {
        Classes.Add("tick");
        Content = Ui.Icon(Icons.Check, 14);
        Focusable = false;
        AutomationProperties.SetAccessibilityView(this, AccessibilityView.Raw);
    }

    protected override void OnClick()
    {
        base.OnClick();
        if (this.FindAncestorOfType<ListBoxItem>() is { } line) line.IsSelected = !line.IsSelected;
    }
}
