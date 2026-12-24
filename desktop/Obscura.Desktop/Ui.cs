using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Documents;
using Avalonia.Controls.Primitives;
using Avalonia.Controls.Shapes;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;

namespace Obscura.Desktop;

/// <summary>The few building blocks every screen is made of. What they look like is in App.axaml.</summary>
internal static class Ui
{
    // ── panels ───────────────────────────────────────────────────────────────

    /// <summary>A dark panel with a line of light along its upper edge.</summary>
    public static Border Card(Control content) => new()
    {
        Classes = { "panel" },
        Child = new Panel { Children = { new Border { Classes = { "glint" } }, content } },
    };

    /// <summary>
    /// A panel with some rows in it.
    ///
    /// The children go in a single-column <see cref="Grid"/> rather than a <see cref="StackPanel"/>,
    /// and that is load-bearing rather than a style choice. A vertical StackPanel takes its width
    /// from the widest child it measures, so a long paragraph sized the panel instead of wrapping
    /// inside it. A Grid hands each row exactly the column width, which is what makes the wrap happen
    /// where the border is.
    /// </summary>
    public static Border Panel(params Control[] children) => Card(Rows(children));

    public static Grid Rows(params Control[] children)
    {
        var grid = new Grid { Margin = new Thickness(22, 18, 22, 22) };
        foreach (var child in children)
        {
            grid.RowDefinitions.Add(new RowDefinition(GridLength.Auto));
            if (grid.Children.Count > 0) child.Margin = new Thickness(0, 14, 0, 0);
            Grid.SetRow(child, grid.Children.Count);
            grid.Children.Add(child);
        }
        return grid;
    }

    /// <summary>A page that scrolls when it is longer than the window.</summary>
    public static ScrollViewer Scrolling(Control content) => new()
    {
        Content = content,
        // Otherwise it offers its content unlimited width, and a sentence never wraps.
        HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
    };

    // ── text ─────────────────────────────────────────────────────────────────

    /// <summary>The name of a page.</summary>
    public static TextBlock Title(string text)
    {
        var title = new TextBlock { Text = text, Classes = { "page" }, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetHeadingLevel(title, 1);
        return title;
    }

    public static TextBlock Heading(string text)
    {
        var heading = new TextBlock { Text = text, Classes = { "title" }, VerticalAlignment = VerticalAlignment.Center };
        AutomationProperties.SetHeadingLevel(heading, 2);
        return heading;
    }

    public static TextBlock Muted(string text) => new() { Text = text, Classes = { "muted" } };

    public static TextBlock Faint(string text) => new() { Text = text, Classes = { "faint" }, VerticalAlignment = VerticalAlignment.Center };

    public static TextBlock Problem()
    {
        var problem = new TextBlock { Classes = { "problem" }, IsVisible = false };
        AutomationProperties.SetLiveSetting(problem, AutomationLiveSetting.Assertive);
        return problem;
    }

    public static void Say(this TextBlock problem, string? text)
    {
        problem.Text = text;
        problem.IsVisible = !string.IsNullOrEmpty(text);
    }

    public static Border Rule() => new() { Classes = { "rule" } };

    /// <summary>Take a control out of the page it was on, so that it can be part of the next one.</summary>
    public static T Free<T>(this T control) where T : Control
    {
        (control.Parent as Panel)?.Children.Remove(control);
        return control;
    }

    // ── lines ────────────────────────────────────────────────────────────────

    public static WrapPanel Row(params Control[] children)
    {
        var row = new WrapPanel { Orientation = Orientation.Horizontal, ItemSpacing = 10, LineSpacing = 8 };
        foreach (var child in children) row.Children.Add(child);
        return row;
    }

    /// <summary>What a page is called, and one more thing at the end of that line. A long name is cut off, not wrapped.</summary>
    public static Grid Head(string title, params Control[] right)
    {
        var name = Title(title);
        name.TextWrapping = TextWrapping.NoWrap;
        name.TextTrimming = TextTrimming.CharacterEllipsis;
        ToolTip.SetTip(name, title);
        var head = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), ColumnSpacing = 20, MinHeight = 40 };
        head.Children.Add(name);
        var row = Row(right);
        row.VerticalAlignment = VerticalAlignment.Center;
        Grid.SetColumn(row, 1);
        head.Children.Add(row);
        return head;
    }

    // ── icons ────────────────────────────────────────────────────────────────

    /// <summary>A line drawing in the color of the text around it.</summary>
    public static Control Icon(Geometry shape, double size = 20)
    {
        var path = new Avalonia.Controls.Shapes.Path { Classes = { "icon" }, Data = shape, Width = 24, Height = 24 };
        path[!Shape.StrokeProperty] = path[!TextElement.ForegroundProperty];
        return new Viewbox { Width = size, Height = size, Child = path };
    }

    /// <summary>In the place of a picture that there is none of.</summary>
    public static Panel Sign(Geometry shape)
    {
        var icon = Icon(shape, 30);
        icon.HorizontalAlignment = HorizontalAlignment.Center;
        icon.VerticalAlignment = VerticalAlignment.Center;
        return new Panel { Classes = { "sign" }, Children = { icon } };
    }

    // ── buttons ──────────────────────────────────────────────────────────────

    /// <summary>
    /// A button, gold unless <paramref name="style"/> says otherwise. There is one gold one on a page: what most people
    /// came to do. "second" is any other, and "link" is a word to click, "quiet", "plain" or with "danger".
    /// </summary>
    public static Button Button(string text, Action click, string style = "", Geometry? icon = null, Geometry? iconAfter = null)
    {
        var content = new StackPanel { Orientation = Orientation.Horizontal, Spacing = 9, HorizontalAlignment = HorizontalAlignment.Center };
        if (icon is not null) content.Children.Add(Icon(icon));
        content.Children.Add(new TextBlock { VerticalAlignment = VerticalAlignment.Center });
        if (iconAfter is not null) content.Children.Add(Icon(iconAfter));
        var button = new Button { Content = content };
        foreach (var name in style.Split(' ', StringSplitOptions.RemoveEmptyEntries)) button.Classes.Add(name);
        button.SetText(text);
        button.Click += (_, _) => click();
        return button;
    }

    public static void SetText(this Button button, string text)
    {
        ((StackPanel)button.Content!).Children.OfType<TextBlock>().Single().Text = text;
        AutomationProperties.SetName(button, text);
    }

    // ── things to fill in ────────────────────────────────────────────────────

    /// <summary>What a box is for stands over it, and a screen reader hears it from the box.</summary>
    private static TextBox Named(string label, TextBox box)
    {
        AutomationProperties.SetName(box, label);
        return box;
    }

    /// <summary>A box with its label over it, and perhaps something about what is in it below. All of it comes and goes with the box.</summary>
    public static StackPanel Field(TextBox box, TextBlock? about = null)
    {
        var label = new TextBlock { Text = AutomationProperties.GetName(box), Classes = { "label" } };
        var field = new StackPanel { Spacing = 7, Children = { label, box } };
        if (about is not null) field.Children.Add(about);
        field[!Visual.IsVisibleProperty] = box[!Visual.IsVisibleProperty];
        return field;
    }

    /// <summary>How far someone is with a box. It takes no room before there is something to say.</summary>
    public static TextBlock Hint()
    {
        var hint = new TextBlock { Classes = { "faint" }, IsVisible = false };
        hint.GetObservable(TextBlock.TextProperty).Subscribe(new Avalonia.Reactive.AnonymousObserver<string?>(text => hint.IsVisible = !string.IsNullOrEmpty(text)));
        return hint;
    }

    public static TextBox Box(string label) => Named(label, new());

    public static TextBox Secret(string label) => Named(label, new()
    {
        PasswordChar = '•',
        // The eye at the end of the box. Typing a long password blind is how it ends up wrong.
        Classes = { "revealPasswordButton" },
    });

    public static TextBox PhraseBox(string label) => Named(label, new()
    {
        AcceptsReturn = true,
        TextWrapping = TextWrapping.Wrap,
        Classes = { "phrase" },
    });

    /// <summary>Enter does what the button next to the box does.</summary>
    public static T OnEnter<T>(this T control, Action act) where T : InputElement
    {
        control.KeyDown += (_, e) =>
        {
            if (e.Key != Key.Enter || e.KeyModifiers != KeyModifiers.None) return;
            e.Handled = true;
            act();
        };
        return control;
    }

    /// <summary>
    /// The "i" bubble. The screen states the fact; the reasoning sits one click away, because four sentences of caveat
    /// under every control is how people learn to read none of it.
    /// </summary>
    public static Button Info(string title, params string[] paragraphs)
    {
        var body = new StackPanel { Spacing = 10, MaxWidth = 380, Children = { Heading(title) } };
        foreach (var paragraph in paragraphs) body.Children.Add(Muted(paragraph));

        var button = new Button
        {
            Content = "i",
            Classes = { "second", "round" },
            VerticalAlignment = VerticalAlignment.Center,
            // Transient leaves the keyboard with this button. Otherwise it goes looking for something to focus in the
            // bubble, finds nothing, and ends up at the far end of the window.
            Flyout = new Flyout { Content = body, Placement = PlacementMode.Bottom, ShowMode = FlyoutShowMode.Transient },
        };
        AutomationProperties.SetName(button, title);
        button.KeyDown += (_, e) =>
        {
            if (e.Key == Key.Escape) button.Flyout.Hide();
        };
        return button;
    }

    // ── numbers and dates ────────────────────────────────────────────────────

    public static string Size(long? bytes) => bytes switch
    {
        null => "unknown",
        < 1000 => $"{bytes} B",
        < 1_000_000 => $"{bytes / 1000.0:0.#} KB",
        < 1_000_000_000 => $"{bytes / 1_000_000.0:0.#} MB",
        _ => $"{bytes / 1_000_000_000.0:0.##} GB",
    };

    public static string Date(DateTimeOffset? at) => at?.LocalDateTime.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) ?? "";

    /// <summary>Short enough for a column. The year only when it is not this one.</summary>
    public static string Day(DateTimeOffset? at, DateTimeOffset now) =>
        at?.LocalDateTime.ToString(at.Value.LocalDateTime.Year == now.LocalDateTime.Year ? "MMM d" : "MMM d, yyyy", CultureInfo.InvariantCulture) ?? "";

    public static string Count(int n, string one, string? many = null) => n == 1 ? $"1 {one}" : $"{n} {many ?? one + "s"}";
}
