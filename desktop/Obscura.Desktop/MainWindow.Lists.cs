using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Controls.Templates;
using Avalonia.Input;
using Avalonia.Interactivity;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.VisualTree;

namespace Obscura.Desktop;

/// <summary>What the pages with lists share: the lists themselves, choosing in them, and the bar that says what can be done.</summary>
public partial class MainWindow
{
    /// <summary>Something that can be done with what is chosen, as a button in the bar and as a line in the menu.</summary>
    private sealed record Act(string Text, Geometry Icon, Action Do, string Style = "plain");

    /// <summary>What is chosen, in words, and what can be done with it.</summary>
    private sealed record Choice(string Name, string Detail, IReadOnlyList<Act> Acts);

    /// <summary>The lists of the page. What is chosen in any of them is what the actions are for.</summary>
    private readonly List<ListBox> _lists = [];

    /// <summary>What to say about <see cref="_lists"/>, or null while nothing is chosen.</summary>
    private Func<Choice?> _chosen = () => null;

    private List<T> Chosen<T>() => [.. _lists.SelectMany(list => list.SelectedItems!.OfType<T>()).Distinct()];

    /// <summary>A new page begins without lists. <paramref name="chosen"/> tells what can be done with what is chosen in them.</summary>
    private void BeginLists(Func<Choice?> chosen)
    {
        _lists.Clear();
        _chosen = chosen;
    }

    // ── choosing ─────────────────────────────────────────────────────────────

    private bool _choosingMore;

    /// <summary>With one of these keys down, a click or an arrow adds to what is chosen instead of replacing it.</summary>
    private static bool AddsToSelection(KeyModifiers keys) => (keys & (KeyModifiers.Control | KeyModifiers.Shift | KeyModifiers.Meta)) != 0;

    private static bool On<T>(object? source) where T : class => (source as Visual)?.FindAncestorOfType<T>(includeSelf: true) is not null;

    /// <summary>Make a list part of the page: choosing in it, opening with a double click, and the menu of the right button.</summary>
    private ListBox OnPage(ListBox list, Action<object>? open = null)
    {
        _lists.Add(list);
        // Asked before the list chooses. When it tells that it has, the keys may be up again.
        list.AddHandler(PointerPressedEvent, (_, e) => _choosingMore = AddsToSelection(e.KeyModifiers) || On<Tick>(e.Source), RoutingStrategies.Tunnel);
        list.SelectionChanged += (_, _) =>
        {
            // Two lists on one page choose like one: a plain click in this one ends what was chosen in the other.
            if (_choosingMore || list.SelectedItems!.Count == 0) return;
            foreach (var other in _lists.Where(other => other != list && other.SelectedItems!.Count > 0)) other.SelectedItems!.Clear();
        };
        list.DoubleTapped += (_, e) =>
        {
            if (!On<Button>(e.Source) && (e.Source as Visual)?.FindAncestorOfType<ListBoxItem>(includeSelf: true)?.DataContext is { } item) open?.Invoke(item);
        };
        // The right button has chosen the line under it by now, unless that was one of several already.
        list.ContextRequested += (sender, e) =>
        {
            if (_chosen() is not { } choice || (e.Source as Visual)?.FindAncestorOfType<ListBoxItem>(includeSelf: true) is not { } line) return;
            e.Handled = true;
            Menu(choice).ShowAt(line, showAtPointer: e.TryGetPosition(line, out _));
        };
        return list;
    }

    /// <summary>The menu that was opened last. It is a window of its own, so it has to be closed when the vault is locked.</summary>
    internal MenuFlyout? OpenMenu { get; private set; }

    private MenuFlyout Menu(Choice choice)
    {
        var menu = new MenuFlyout { Placement = PlacementMode.BottomEdgeAlignedRight };
        foreach (var act in choice.Acts)
        {
            var item = new MenuItem { Header = act.Text, Icon = Ui.Icon(act.Icon, 18) };
            item.Classes.Set("danger", act.Style == "danger");
            item.Click += (_, _) => act.Do();
            menu.Items.Add(item);
        }
        return OpenMenu = menu;
    }

    /// <summary>The dots at the end of a line. For all that is chosen when the line is part of it, and else for this one alone.</summary>
    private Button MenuButton(string name)
    {
        var button = new Button { Content = Ui.Icon(Icons.More), Classes = { "dots" }, Focusable = false };
        button.Click += (_, _) =>
        {
            if (button.FindAncestorOfType<ListBoxItem>() is { IsSelected: false } line)
            {
                foreach (var list in _lists) list.SelectedItems!.Clear();
                line.IsSelected = true;
            }
            if (_chosen() is { } choice) Menu(choice).ShowAt(button);
        };
        AutomationProperties.SetName(button, $"Actions for {name}");
        return button;
    }

    // ── the page ─────────────────────────────────────────────────────────────

    /// <summary>
    /// The bar over the lists. It says what is on the page, and once something is chosen what that is and what can be done
    /// with it. It is always there, so that nothing moves under the mouse when someone chooses. Call it last.
    /// </summary>
    /// <param name="otherwise">What can be done while nothing is chosen.</param>
    private Border ActionBar(string summary, params Act[] otherwise)
    {
        var name = new TextBlock { Classes = { "name" }, FontSize = 17, VerticalAlignment = VerticalAlignment.Center };
        var detail = new TextBlock { Classes = { "faint", "summary" }, FontSize = 14, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis, VerticalAlignment = VerticalAlignment.Center };
        var acts = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        var content = new Grid { ColumnDefinitions = new ColumnDefinitions("Auto,*,Auto"), Margin = new Thickness(18, 0, 8, 0), Height = 42 };
        void Put(int column, Control control)
        {
            Grid.SetColumn(control, column);
            content.Children.Add(control);
        }
        Put(0, name);
        Put(1, detail);
        Put(2, acts);
        // The actions come first. A name that has no room next to them is cut off.
        content.SizeChanged += (_, _) => name.MaxWidth = Math.Max(40, content.Bounds.Width - acts.DesiredSize.Width - 20);
        acts.SizeChanged += (_, _) => name.MaxWidth = Math.Max(40, content.Bounds.Width - acts.DesiredSize.Width - 20);

        void Tell()
        {
            var choice = _chosen();
            name.Text = choice?.Name;
            name.IsVisible = choice is not null;
            detail.Text = choice?.Detail ?? summary;
            detail.Margin = new Thickness(choice is null ? 0 : 12, 0, 0, 0);
            acts.Children.Clear();
            foreach (var act in choice?.Acts ?? otherwise) acts.Children.Add(Ui.Button(act.Text, act.Do, $"link {act.Style}", act.Icon));
        }
        foreach (var list in _lists) list.SelectionChanged += (_, _) => Tell();
        Tell();
        var bar = Ui.Card(content);
        bar.Margin = new Thickness(0, 0, 0, 14);
        return bar;
    }

    /// <summary>A panel with a list in it.</summary>
    private static Border ListCard(string? title, ListBox list)
    {
        list.Margin = new Thickness(8, title is null ? 8 : 0, 8, 6);
        // What can be left out when there is not much room, the list decides by its own width.
        list.SizeChanged += (_, e) => list.Classes.Set("narrow", e.NewSize.Width < 400);
        if (title is null) return Ui.Card(list);
        var content = new DockPanel();
        var heading = Ui.Heading(title);
        heading.Margin = new Thickness(16, 11, 16, 3);
        DockPanel.SetDock(heading, Dock.Top);
        content.Children.Add(heading);
        content.Children.Add(list);
        return Ui.Card(content);
    }

    /// <summary>In the place of a list with nothing in it.</summary>
    private static Border Empty(string title, string detail = "")
    {
        var card = Ui.Panel(Ui.Heading(title), new TextBlock { Text = detail, Classes = { "muted" }, IsVisible = detail.Length > 0 });
        card.VerticalAlignment = VerticalAlignment.Top;
        return card;
    }

    /// <summary>
    /// A page with lists: what it is called, some lines, and the lists, which get the rest of the window. They are as
    /// tall as what is in them.
    /// </summary>
    private void ShowLists(Tab tab, string page, Control head, IEnumerable<Control> above, Control lists, Func<double, double> least)
    {
        head.Margin = new Thickness(0, 0, 0, 10);
        var content = new ListPage { Least = least, Margin = new Thickness(26, 18, 26, 20) };
        content.Children.Add(head);
        foreach (var control in above) content.Children.Add(control);
        content.Children.Add(lists);
        Show(content.InWindow(), tab, page);
        var first = _lists.Find(list => list.SelectedItems!.Count > 0) ?? _lists.Find(list => list.Items.Count > 0 && list.IsEnabled && !list.Classes.Contains("film"));
        if (first is not null) FocusList(first);
    }

    /// <summary>The list cannot take the cursor, only a line of it can.</summary>
    private void FocusList(ListBox list) => list.Loaded += (_, _) =>
    {
        // The headings between the photos are no place for it either.
        var index = list.SelectedIndex >= 0 ? list.SelectedIndex : list.Items.ToList().FindIndex(item => item is not Control);
        if (index < 0) return;
        if (list.SelectedIndex >= 0) list.ScrollIntoView(index);
        FocusFirst(list.ContainerFromIndex(index) ?? list);
    };

    // ── a line ───────────────────────────────────────────────────────────────

    /// <summary>What kind of thing it is, and under the mouse and while it is chosen the mark in the same place.</summary>
    private static Panel Sort(Geometry icon, bool isFolder = false)
    {
        var kind = new Panel { Classes = { "kind" }, HorizontalAlignment = HorizontalAlignment.Left, VerticalAlignment = VerticalAlignment.Center, Children = { Ui.Icon(icon), new Tick() } };
        kind.Classes.Set("folder", isFolder);
        return kind;
    }

    /// <summary>A line of a list: an icon, a name with something under it or without, and some columns after that.</summary>
    private static Grid Line(Panel kind, string name, string? under, params Control[] columns)
    {
        var line = new Grid { Classes = { "line" }, ColumnDefinitions = new ColumnDefinitions("41,*") };
        kind.Margin = new Thickness(8, 0, 0, 0);
        line.Children.Add(kind);
        var text = new StackPanel { VerticalAlignment = VerticalAlignment.Center, Spacing = 1, Margin = new Thickness(0, under is null ? 0 : 7), Children = { new TextBlock { Text = name, Classes = { "name" } } } };
        if (under is not null) text.Children.Add(new TextBlock { Text = under, Classes = { "faint" }, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis });
        Grid.SetColumn(text, 1);
        line.Children.Add(text);
        foreach (var column in columns)
        {
            line.ColumnDefinitions.Add(new ColumnDefinition(GridLength.Auto));
            column.VerticalAlignment = VerticalAlignment.Center;
            Grid.SetColumn(column, line.ColumnDefinitions.Count - 1);
            line.Children.Add(column);
        }
        var under_ = new Border { Classes = { "under" }, Margin = new Thickness(8, 0) };
        Grid.SetColumnSpan(under_, line.ColumnDefinitions.Count);
        line.Children.Add(under_);
        return line;
    }

    /// <summary>A number or a date at the end of a line, always as wide, so that the lines stand under one another.</summary>
    private static TextBlock Cell(string text, double width, string style = "") => new()
    {
        Text = text,
        Classes = { "faint", style.Length > 0 ? style : "cell" },
        MinWidth = width,
        Margin = new Thickness(12, 0, 0, 0),
        TextWrapping = TextWrapping.NoWrap,
        TextAlignment = TextAlignment.Right,
    };
}
