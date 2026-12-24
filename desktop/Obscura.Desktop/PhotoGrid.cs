using System.Collections.Specialized;
using Avalonia;
using Avalonia.Controls;
using Avalonia.Input;
using Avalonia.Layout;

namespace Obscura.Desktop;

/// <summary>
/// Tiles of one size, in rows under the heading of their month.
///
/// Only those that someone is looking at exist, which is what lets a library of ten years open and scroll at once. Where
/// each one belongs follows from its number, so nothing has to be measured to know how long the page is.
/// </summary>
internal sealed class PhotoGrid : VirtualizingPanel
{
    private const double SmallestTile = 150;
    private const double Shape = 0.75;
    private const double Gap = 10;
    private const double HeadingHeight = 52;

    /// <summary>A heading, or some tiles next to one another.</summary>
    private readonly record struct Line(double Top, double Height, int First, int Count, bool IsHeading);

    private readonly List<Line> _lines = [];
    private readonly SortedDictionary<int, Control> _made = [];
    private double _laidOutFor = -1;
    private Size _tile;
    private double _height;
    private int _columns = 1;
    private Rect _viewport;

    public PhotoGrid() => EffectiveViewportChanged += (_, e) =>
    {
        var before = Visible();
        _viewport = e.EffectiveViewport;
        if (Visible() != before) InvalidateMeasure();
    };

    // ── where everything is ──────────────────────────────────────────────────

    private void LayOut(double width)
    {
        if (width == _laidOutFor) return;
        _laidOutFor = width;
        _columns = Math.Max(1, (int)((width + Gap) / (SmallestTile + Gap)));
        var across = (width - Gap * (_columns - 1)) / _columns;
        _tile = new Size(across, Math.Round(across * Shape));
        _lines.Clear();
        var top = 0.0;
        for (var i = 0; i < Items.Count;)
        {
            if (Items[i] is Control)
            {
                _lines.Add(new Line(top, HeadingHeight, i++, 1, IsHeading: true));
                top += HeadingHeight;
                continue;
            }
            var count = 1;
            while (count < _columns && i + count < Items.Count && Items[i + count] is not Control) count++;
            _lines.Add(new Line(top, _tile.Height, i, count, IsHeading: false));
            top += _tile.Height + Gap;
            i += count;
        }
        _height = top;
    }

    private int LineAt(double y)
    {
        var (from, to) = (0, _lines.Count - 1);
        while (from < to)
        {
            var middle = (from + to + 1) / 2;
            if (_lines[middle].Top <= y) from = middle;
            else to = middle - 1;
        }
        return Math.Max(0, from);
    }

    private int LineOf(int index)
    {
        var (from, to) = (0, _lines.Count - 1);
        while (from < to)
        {
            var middle = (from + to + 1) / 2;
            if (_lines[middle].First <= index) from = middle;
            else to = middle - 1;
        }
        return Math.Max(0, from);
    }

    /// <summary>The lines on the screen, and one more on each side, so that the next one is there before it is seen.</summary>
    private (int First, int Last) Visible()
    {
        if (_lines.Count == 0) return (0, -1);
        var bottom = _viewport.Height > 0 ? _viewport.Bottom : 900;
        return (Math.Max(0, LineAt(_viewport.Top) - 1), Math.Min(_lines.Count - 1, LineAt(bottom) + 1));
    }

    private Rect PlaceOf(int index)
    {
        var line = _lines[LineOf(index)];
        return line.IsHeading
            ? new Rect(0, line.Top, Math.Max(0, _laidOutFor), line.Height)
            : new Rect((index - line.First) * (_tile.Width + Gap), line.Top, _tile.Width, _tile.Height);
    }

    // ── making them ──────────────────────────────────────────────────────────

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 800;
        LayOut(width);
        var (firstLine, lastLine) = Visible();
        var (first, last) = lastLine < 0 ? (0, -1) : (_lines[firstLine].First, _lines[lastLine].First + _lines[lastLine].Count - 1);
        foreach (var (index, control) in _made.ToList())
        {
            // The one with the cursor stays, or the keyboard would lose its place.
            if ((index < first || index > last) && !control.IsKeyboardFocusWithin) Discard(index, control);
        }
        for (var i = first; i <= last; i++) Make(i);
        foreach (var (index, control) in _made) control.Measure(PlaceOf(index).Size);
        return new Size(width, _height);
    }

    protected override Size ArrangeOverride(Size size)
    {
        foreach (var (index, control) in _made) control.Arrange(PlaceOf(index));
        return size;
    }

    private Control Make(int index)
    {
        if (_made.TryGetValue(index, out var there)) return there;
        var generator = ItemContainerGenerator!;
        var item = Items[index];
        var control = generator.NeedsContainer(item, index, out var kind) ? generator.CreateContainer(item, index, kind) : (Control)item!;
        generator.PrepareItemContainer(control, item, index);
        AddInternalChild(control);
        generator.ItemContainerPrepared(control, item, index);
        return _made[index] = control;
    }

    private void Discard(int index, Control control)
    {
        ItemContainerGenerator!.ClearItemContainer(control);
        RemoveInternalChild(control);
        _made.Remove(index);
    }

    protected override void OnItemsChanged(IReadOnlyList<object?> items, NotifyCollectionChangedEventArgs e)
    {
        foreach (var (index, control) in _made.ToList()) Discard(index, control);
        _laidOutFor = -1;
        InvalidateMeasure();
    }

    // ── what the list asks ───────────────────────────────────────────────────

    protected override Control? ContainerFromIndex(int index) => _made.GetValueOrDefault(index);

    protected override int IndexFromContainer(Control container)
    {
        foreach (var (index, control) in _made)
        {
            if (control == container) return index;
        }
        return -1;
    }

    protected override IEnumerable<Control>? GetRealizedContainers() => _made.Values;

    protected override Control? ScrollIntoView(int index)
    {
        if (index < 0 || index >= Items.Count || _lines.Count == 0) return null;
        var made = Make(index);
        this.BringIntoView(PlaceOf(index));
        UpdateLayout();
        return made;
    }

    protected override IInputElement? GetControl(NavigationDirection direction, IInputElement? from, bool wrap)
    {
        if (_lines.Count == 0) return null;
        var index = from is Control control ? IndexFromContainer(control) : -1;
        var target = direction switch
        {
            NavigationDirection.First => Step(-1, 1),
            NavigationDirection.Last => Step(Items.Count, -1),
            NavigationDirection.Next or NavigationDirection.Right => Step(index, 1),
            NavigationDirection.Previous or NavigationDirection.Left => Step(index, -1),
            NavigationDirection.Down => Lines(index, 1),
            NavigationDirection.Up => Lines(index, -1),
            NavigationDirection.PageDown => Lines(index, LinesOnScreen()),
            NavigationDirection.PageUp => Lines(index, -LinesOnScreen()),
            _ => -1,
        };
        return target < 0 ? from : ScrollIntoView(target);
    }

    private int LinesOnScreen() => Math.Max(1, (int)(_viewport.Height / (_tile.Height + Gap)) - 1);

    /// <summary>The next tile in this direction. Headings are not for the cursor.</summary>
    private int Step(int index, int by)
    {
        for (var i = index + by; i >= 0 && i < Items.Count; i += by)
        {
            if (Items[i] is not Control) return i;
        }
        return -1;
    }

    /// <summary>Some lines up or down, in the same column where there is one. As far as there are lines.</summary>
    private int Lines(int index, int by)
    {
        if (index < 0) return Step(-1, 1);
        var line = LineOf(index);
        var column = index - _lines[line].First;
        var target = line;
        for (var left = Math.Abs(by); left > 0;)
        {
            var next = target + Math.Sign(by);
            while (next >= 0 && next < _lines.Count && _lines[next].IsHeading) next += Math.Sign(by);
            if (next < 0 || next >= _lines.Count) break;
            target = next;
            left--;
        }
        return target == line ? -1 : _lines[target].First + Math.Min(column, _lines[target].Count - 1);
    }
}

/// <summary>
/// The newest photos in one row, the first of them large. The others take turns in width, as in a printed strip, and as
/// many are there as fit.
/// </summary>
internal sealed class FilmStrip : Panel, INavigableContainer
{
    private const double Large = 2.4;
    private static readonly double[] Small = [1, 1.32, 1, 1.32];
    private const double Gap = 10;

    /// <summary>How many photos fit into a width without getting too narrow to be recognized.</summary>
    public static int ThatFit(double width)
    {
        const double Narrowest = 130;
        var (count, parts) = (1, Large);
        while (count < 9)
        {
            parts += Small[(count - 1) % Small.Length];
            if ((width - Gap * count) / parts < Narrowest) break;
            count++;
        }
        return count;
    }

    private static double Part(int index) => index == 0 ? Large : Small[(index - 1) % Small.Length];

    private double Unit(double width)
    {
        var parts = 0.0;
        for (var i = 0; i < Children.Count; i++) parts += Part(i);
        // One photo alone does not become a poster.
        return Math.Max(0, (width - Gap * (Children.Count - 1)) / Math.Max(parts, Large + Small[0] + Small[1]));
    }

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 800;
        var height = double.IsFinite(available.Height) ? available.Height : 164;
        var unit = Unit(width);
        for (var i = 0; i < Children.Count; i++) Children[i].Measure(new Size(unit * Part(i), height));
        return new Size(width, height);
    }

    protected override Size ArrangeOverride(Size size)
    {
        var (unit, left) = (Unit(size.Width), 0.0);
        for (var i = 0; i < Children.Count; i++)
        {
            var width = unit * Part(i);
            Children[i].Arrange(new Rect(left, 0, width, size.Height));
            left += width + Gap;
        }
        return size;
    }

    public IInputElement? GetControl(NavigationDirection direction, IInputElement? from, bool wrap)
    {
        if (Children.Count == 0) return null;
        var index = from is Control control ? Children.IndexOf(control) : -1;
        var target = direction switch
        {
            NavigationDirection.First => 0,
            NavigationDirection.Last => Children.Count - 1,
            NavigationDirection.Next or NavigationDirection.Right => index + 1,
            NavigationDirection.Previous or NavigationDirection.Left => index - 1,
            _ => -1,
        };
        return target >= 0 && target < Children.Count ? Children[target] : null;
    }
}
