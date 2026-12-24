using Avalonia;
using Avalonia.Controls;

namespace Obscura.Desktop;

/// <summary>Two ends of a line. When they do not fit next to one another they get a line each.</summary>
internal sealed class Ends : Panel
{
    private const double Gap = 14;
    private const double LineGap = 8;

    public Ends(Control left, Control right)
    {
        Children.Add(left);
        Children.Add(right);
    }

    private bool FitsInto(double width) => Children[0].DesiredSize.Width + Gap + Children[1].DesiredSize.Width <= width;

    protected override Size MeasureOverride(Size available)
    {
        foreach (var child in Children) child.Measure(Size.Infinity);
        if (FitsInto(available.Width)) return new Size(double.IsFinite(available.Width) ? available.Width : 0, Children.Max(child => child.DesiredSize.Height));
        foreach (var child in Children) child.Measure(new Size(available.Width, double.PositiveInfinity));
        return new Size(available.Width, Children.Sum(child => child.DesiredSize.Height) + (Children[0].DesiredSize.Height > 0 ? LineGap : 0));
    }

    protected override Size ArrangeOverride(Size size)
    {
        var (left, right) = (Children[0], Children[1]);
        var width = Math.Min(size.Width, right.DesiredSize.Width);
        if (FitsInto(size.Width))
        {
            left.Arrange(new Rect(0, 0, size.Width - width - Gap, size.Height));
            right.Arrange(new Rect(size.Width - width, 0, width, size.Height));
            return size;
        }
        left.Arrange(new Rect(0, 0, size.Width, left.DesiredSize.Height));
        right.Arrange(new Rect(size.Width - width, size.Height - right.DesiredSize.Height, width, right.DesiredSize.Height));
        return size;
    }
}

/// <summary>
/// The words of a phrase in up to four columns: as many as the widest of them has room in, with all its letters. They are
/// copied by hand, and nobody sees that a letter is missing.
/// </summary>
internal sealed class WordGrid : Panel
{
    private const double Gap = 12;
    private const double LineGap = 9;
    private const double Narrowest = 160;
    private const int Most = 4;

    private int _columns = 1;
    private double _height;

    private double CellOf(double width) => (width - Gap * (_columns - 1)) / _columns;

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 880;
        foreach (var child in Children) child.Measure(Size.Infinity);
        var widest = Math.Max(Narrowest, Children.Max(child => child.DesiredSize.Width));
        _columns = Math.Clamp((int)((width + Gap) / (widest + Gap)), 1, Most);
        _height = Children.Max(child => child.DesiredSize.Height);
        foreach (var child in Children) child.Measure(new Size(CellOf(width), _height));
        var lines = (Children.Count + _columns - 1) / _columns;
        return new Size(width, lines * (_height + LineGap) - LineGap);
    }

    protected override Size ArrangeOverride(Size size)
    {
        var width = CellOf(size.Width);
        for (var i = 0; i < Children.Count; i++) Children[i].Arrange(new Rect(i % _columns * (width + Gap), i / _columns * (_height + LineGap), width, _height));
        return size;
    }
}

/// <summary>
/// Folders at the left and files at the right, or under one another when the window is narrow. As tall as what is in them
/// and no taller than there is room, and where there is more, each of them scrolls.
/// </summary>
internal sealed class SideBySide : Panel
{
    private const double Gap = 16;
    private const double ShareOfFirst = 0.37;
    private const double Narrowest = 600;

    /// <summary>What two lists need to be of any use, when the window is as low as it can be.</summary>
    public static double LeastHeight(double width, int lists) => lists > 1 && width < Narrowest ? 300 : 172;

    private static bool IsWide(double width) => width >= Narrowest;

    private static double First(double width) => Math.Floor((width - Gap) * ShareOfFirst);

    protected override Size MeasureOverride(Size available)
    {
        if (Children.Count < 2)
        {
            foreach (var child in Children) child.Measure(available);
            return new Size(available.Width, Children.Select(child => child.DesiredSize.Height).DefaultIfEmpty().Max());
        }
        if (IsWide(available.Width))
        {
            var first = First(available.Width);
            Children[0].Measure(new Size(first, available.Height));
            Children[1].Measure(new Size(available.Width - first - Gap, available.Height));
            return new Size(available.Width, Children.Max(child => child.DesiredSize.Height));
        }
        // The upper one takes no more than half as long as the lower one needs the rest.
        var room = available.Height - Gap;
        Children[1].Measure(new Size(available.Width, room));
        Children[0].Measure(new Size(available.Width, Math.Max(room / 2, room - Children[1].DesiredSize.Height)));
        Children[1].Measure(new Size(available.Width, Math.Max(0, room - Children[0].DesiredSize.Height)));
        return new Size(available.Width, Children.Sum(child => child.DesiredSize.Height) + Gap);
    }

    protected override Size ArrangeOverride(Size size)
    {
        if (Children.Count < 2)
        {
            foreach (var child in Children) child.Arrange(new Rect(size));
            return size;
        }
        if (IsWide(size.Width))
        {
            var first = First(size.Width);
            Children[0].Arrange(new Rect(0, 0, first, size.Height));
            Children[1].Arrange(new Rect(first + Gap, 0, size.Width - first - Gap, size.Height));
            return size;
        }
        var top = Children[0].DesiredSize.Height;
        Children[0].Arrange(new Rect(0, 0, size.Width, top));
        Children[1].Arrange(new Rect(0, top + Gap, size.Width, Math.Max(0, size.Height - top - Gap)));
        return size;
    }
}

/// <summary>
/// A page with lists. What is above them keeps its height and the last child gets the rest, so the lists scroll and the
/// actions stay where they are. In a window too low for that the lists keep a few lines and the page scrolls as a whole.
/// </summary>
internal sealed class ListPage : Panel
{
    /// <summary>What the last child needs at least, for the width of the page.</summary>
    public required Func<double, double> Least { get; init; }

    /// <summary>How high the window is for this page.</summary>
    public static readonly StyledProperty<double> RoomProperty = AvaloniaProperty.Register<ListPage, double>(nameof(Room));

    public double Room
    {
        get => GetValue(RoomProperty);
        set => SetValue(RoomProperty, value);
    }

    static ListPage() => AffectsMeasure<ListPage>(RoomProperty);

    private double _rest;

    /// <summary>The page in what scrolls when it has to.</summary>
    public ScrollViewer InWindow()
    {
        var scroll = new ScrollViewer { Content = this, HorizontalScrollBarVisibility = Avalonia.Controls.Primitives.ScrollBarVisibility.Disabled };
        scroll.SizeChanged += (_, e) => Room = e.NewSize.Height - Margin.Top - Margin.Bottom;
        return scroll;
    }

    protected override Size MeasureOverride(Size available)
    {
        var above = 0.0;
        for (var i = 0; i < Children.Count - 1; i++)
        {
            Children[i].Measure(new Size(available.Width, double.PositiveInfinity));
            above += Children[i].DesiredSize.Height;
        }
        _rest = Math.Max(Room - above, Least(available.Width));
        Children[^1].Measure(new Size(available.Width, _rest));
        return new Size(available.Width, above + _rest);
    }

    protected override Size ArrangeOverride(Size size)
    {
        var top = 0.0;
        for (var i = 0; i < Children.Count; i++)
        {
            // Not all that is left of the window: when that has just grown, the lists are not measured for it yet. They would
            // get the same place once more when they are, and what gets the same place again is not laid out again.
            var height = i < Children.Count - 1 ? Children[i].DesiredSize.Height : _rest;
            Children[i].Arrange(new Rect(0, top, size.Width, height));
            top += height;
        }
        return size;
    }
}

/// <summary>
/// Cards in two columns, each where there is more room, or in one when the window is narrow. Where the columns end, the
/// last card of the shorter one is as tall as it takes to end with the other.
/// </summary>
internal sealed class Cards : Panel
{
    private const double Gap = 16;
    private const double Narrowest = 760;

    /// <summary>For a card that needs both columns.</summary>
    public static readonly AttachedProperty<bool> IsWideProperty = AvaloniaProperty.RegisterAttached<Cards, Control, bool>("IsWide");

    private readonly List<Rect> _places = [];

    private double LayOut(double width)
    {
        _places.Clear();
        var columns = width >= Narrowest ? 2 : 1;
        var column = (width - Gap * (columns - 1)) / columns;
        var bottoms = new double[columns];
        var last = new int[columns];
        Array.Fill(last, -1);

        void Align()
        {
            var bottom = bottoms.Max();
            for (var i = 0; i < columns; i++)
            {
                if (last[i] >= 0) _places[last[i]] = _places[last[i]].WithHeight(bottom - Gap - _places[last[i]].Top);
                bottoms[i] = bottom;
                last[i] = -1;
            }
        }

        for (var i = 0; i < Children.Count; i++)
        {
            var both = columns > 1 && Children[i].GetValue(IsWideProperty);
            if (both) Align();
            var at = both ? 0 : Array.IndexOf(bottoms, bottoms.Min());
            var place = new Rect(at * (column + Gap), bottoms[at], both ? width : column, 0);
            Children[i].Measure(new Size(place.Width, double.PositiveInfinity));
            _places.Add(place.WithHeight(Children[i].DesiredSize.Height));
            var bottom = _places[i].Bottom + Gap;
            if (both) Array.Fill(bottoms, bottom);
            else (bottoms[at], last[at]) = (bottom, i);
        }
        Align();
        return Math.Max(0, bottoms.Max() - Gap);
    }

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 880;
        return new Size(width, LayOut(width));
    }

    protected override Size ArrangeOverride(Size size)
    {
        LayOut(size.Width);
        for (var i = 0; i < Children.Count; i++) Children[i].Arrange(_places[i]);
        return size;
    }
}
