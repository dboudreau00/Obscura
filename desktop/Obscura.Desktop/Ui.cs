using System.Globalization;
using Avalonia;
using Avalonia.Automation;
using Avalonia.Controls;
using Avalonia.Controls.Primitives;
using Avalonia.Input;
using Avalonia.Layout;
using Avalonia.Media;

namespace Obscura.Desktop;

/// <summary>The few building blocks every screen is made of.</summary>
internal static class Ui
{
    public static readonly FontFamily Mono = new("Cascadia Mono, Consolas, monospace");

    /// <summary>
    /// A dark card with a gold hairline along its top edge.
    ///
    /// The children go in a single-column <see cref="Grid"/> rather than a <see cref="StackPanel"/>,
    /// and that is load-bearing rather than a style choice. A vertical StackPanel takes its width
    /// from the widest child it measures, so a long paragraph sized the panel instead of wrapping
    /// inside it. A Grid hands each row exactly the column width, which is what makes the wrap happen
    /// where the border is.
    /// </summary>
    public static Border Panel(params Control[] children)
    {
        var grid = new Grid { RowDefinitions = new RowDefinitions("Auto") };
        grid.Children.Add(new Border { Classes = { "hairline" }, Margin = new Thickness(0, -20, 0, 0) });
        for (var i = 0; i < children.Length; i++)
        {
            grid.RowDefinitions.Add(new RowDefinition(GridLength.Auto));
            var child = children[i];
            child.Margin = new Thickness(0, i == 0 ? 8 : 12, 0, 0);
            Grid.SetRow(child, i + 1);
            grid.Children.Add(child);
        }
        return new Border { Classes = { "panel" }, Child = grid };
    }

    /// <summary>
    /// Cards under one another, scrolling when they do not fit. The width is capped because a paragraph set across a
    /// maximised 4K window cannot be read.
    /// </summary>
    public static ScrollViewer Column(params Control[] children)
    {
        var column = new StackPanel { Spacing = 18, MaxWidth = 880, HorizontalAlignment = HorizontalAlignment.Stretch };
        foreach (var child in children) column.Children.Add(child);
        return new ScrollViewer
        {
            Content = column,
            // Otherwise it offers its content unlimited width, and a sentence never wraps.
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
        };
    }

    public static TextBlock Heading(string text) => new() { Text = text, Classes = { "title" }, VerticalAlignment = VerticalAlignment.Center };

    public static TextBlock Muted(string text) => new() { Text = text, Classes = { "muted" } };

    public static TextBlock Faint(string text) => new() { Text = text, Classes = { "faint" }, VerticalAlignment = VerticalAlignment.Center };

    public static TextBlock Problem() => new() { Foreground = new SolidColorBrush(Palette.Bad), IsVisible = false };

    public static void Say(this TextBlock problem, string? text)
    {
        problem.Text = text;
        problem.IsVisible = !string.IsNullOrEmpty(text);
    }

    public static WrapPanel Row(params Control[] children)
    {
        var row = new WrapPanel { Orientation = Orientation.Horizontal, ItemSpacing = 10, LineSpacing = 10 };
        foreach (var child in children) row.Children.Add(child);
        return row;
    }

    /// <summary>Something at the left end of a line and the rest at the right.</summary>
    public static Grid Ends(Control left, params Control[] right)
    {
        var line = new Grid { ColumnDefinitions = new ColumnDefinitions("*,Auto"), ColumnSpacing = 14 };
        line.Children.Add(left);
        var row = Row(right);
        Grid.SetColumn(row, 1);
        line.Children.Add(row);
        return line;
    }

    public static Control Icon(Geometry shape, double size = 20) => new Viewbox
    {
        Width = size,
        Height = size,
        Child = new Avalonia.Controls.Shapes.Path { Classes = { "icon" }, Data = shape, Width = 24, Height = 24 },
    };

    /// <summary>In the place of a picture that there is none of.</summary>
    public static Control Sign(Geometry shape)
    {
        var icon = Icon(shape, 30);
        icon.HorizontalAlignment = HorizontalAlignment.Center;
        icon.VerticalAlignment = VerticalAlignment.Center;
        return icon;
    }

    public static Button Button(string text, Action click, string style = "")
    {
        var button = new Button { Content = text };
        foreach (var name in style.Split(' ', StringSplitOptions.RemoveEmptyEntries)) button.Classes.Add(name);
        button.Click += (_, _) => click();
        return button;
    }

    /// <summary>A placeholder is gone as soon as someone types, and a screen reader needs a name after that too.</summary>
    private static TextBox Named(TextBox box)
    {
        AutomationProperties.SetName(box, box.PlaceholderText);
        return box;
    }

    public static TextBox Box(string placeholder, double width = 340) =>
        Named(new() { PlaceholderText = placeholder, Width = width, HorizontalAlignment = HorizontalAlignment.Left });

    public static TextBox Secret(string placeholder) => Named(new()
    {
        PlaceholderText = placeholder,
        PasswordChar = '•',
        Width = 340,
        HorizontalAlignment = HorizontalAlignment.Left,
        // The eye at the end of the box. Typing a long password blind is how it ends up wrong.
        Classes = { "revealPasswordButton" },
    });

    public static TextBox PhraseBox(string placeholder) => Named(new()
    {
        PlaceholderText = placeholder,
        AcceptsReturn = true,
        Height = 96,
        Width = 520,
        HorizontalAlignment = HorizontalAlignment.Left,
        TextWrapping = TextWrapping.Wrap,
        FontFamily = Mono,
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
        var body = new StackPanel { Spacing = 10, MaxWidth = 380 };
        body.Children.Add(new TextBlock
        {
            Text = title,
            FontWeight = FontWeight.SemiBold,
            Foreground = new SolidColorBrush(Palette.GoldBright),
        });
        foreach (var paragraph in paragraphs) body.Children.Add(Muted(paragraph));

        var button = new Button
        {
            Content = "i",
            Width = 22,
            Height = 22,
            Padding = new Thickness(0),
            FontStyle = FontStyle.Italic,
            HorizontalContentAlignment = HorizontalAlignment.Center,
            VerticalContentAlignment = VerticalAlignment.Center,
            Classes = { "ghost" },
            CornerRadius = new CornerRadius(11),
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

    public static string Size(long? bytes) => bytes switch
    {
        null => "unknown",
        < 1000 => $"{bytes} B",
        < 1_000_000 => $"{bytes / 1000.0:0.#} KB",
        < 1_000_000_000 => $"{bytes / 1_000_000.0:0.#} MB",
        _ => $"{bytes / 1_000_000_000.0:0.##} GB",
    };

    public static string Date(DateTimeOffset? at) => at?.LocalDateTime.ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture) ?? "";

    public static string Count(int n, string one, string? many = null) => n == 1 ? $"1 {one}" : $"{n} {many ?? one + "s"}";
}
