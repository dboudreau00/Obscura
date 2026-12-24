using Avalonia;
using Avalonia.Controls;
using Avalonia.Layout;
using Avalonia.Media;
using Avalonia.VisualTree;
using Row = Obscura.Desktop.MainWindow.Row;

namespace Obscura.Desktop;

/// <summary>
/// One photo: its picture, and its name over it.
///
/// It asks for its picture when it comes onto the screen and gives it back when it leaves, so a page of thousands holds
/// only the ones someone is looking at.
/// </summary>
internal sealed class PhotoTile : Panel
{
    private readonly Thumbnails _source;
    private readonly Image _image = new() { Stretch = Stretch.UniformToFill, HorizontalAlignment = HorizontalAlignment.Stretch, VerticalAlignment = VerticalAlignment.Stretch };
    private readonly Control _sign;
    private CancellationTokenSource? _wanted;
    private Thumbnails.Picture? _picture;
    private PixelSize _asked;

    public Row File { get; }

    /// <summary>Whether a picture is on it. False for a video, for one that cannot be decoded, and until it is there.</summary>
    public bool HasPicture => _picture is not null;

    /// <summary>Whether there will be none.</summary>
    public bool HasSign => _sign.IsVisible;

    public PhotoTile(Thumbnails source, Row file)
    {
        (_source, File) = (source, file);
        ClipToBounds = true;
        _sign = Ui.Sign(VaultIndex.MediumOf(file.Path) == Medium.Video ? Icons.Video : Icons.Photo);
        _sign.IsVisible = VaultIndex.MediumOf(file.Path) == Medium.Video;
        Children.Add(_image);
        Children.Add(_sign);
        Children.Add(new Border
        {
            Classes = { "label" },
            VerticalAlignment = VerticalAlignment.Bottom,
            Child = new TextBlock { Text = file.Entry.Name, TextWrapping = TextWrapping.NoWrap, TextTrimming = TextTrimming.CharacterEllipsis },
        });
        Children.Add(new Tick { HorizontalAlignment = HorizontalAlignment.Right, VerticalAlignment = VerticalAlignment.Top });
        ToolTip.SetTip(this, file.Path);
    }

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        Ask();
    }

    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        GiveBack();
        base.OnDetachedFromVisualTree(e);
    }

    protected override void OnSizeChanged(SizeChangedEventArgs e)
    {
        base.OnSizeChanged(e);
        Ask();
    }

    /// <summary>In pixels of the screen, rounded up, so that dragging the window wider does not make every picture anew for every pixel.</summary>
    private PixelSize Wanted()
    {
        var scaling = Math.Min(3, TopLevel.GetTopLevel(this)?.RenderScaling ?? 1);
        int Roughly(double length) => (int)Math.Ceiling(length * scaling / 64) * 64;
        return new PixelSize(Roughly(Bounds.Width), Roughly(Bounds.Height));
    }

    private async void Ask()
    {
        if (!this.IsAttachedToVisualTree() || Bounds.Width < 1 || Bounds.Height < 1 || HasSign) return;
        var size = Wanted();
        if (size == _asked) return;
        _asked = size;
        _wanted?.Cancel();
        var mine = _wanted = new CancellationTokenSource();
        var picture = await _source.Make(File, size, mine.Token);
        if (mine.IsCancellationRequested)
        {
            if (picture is not null) _source.Release(picture);
            return;
        }
        Drop();
        _picture = picture;
        _image.Source = picture?.Bitmap;
        _sign.IsVisible = picture is null;
    }

    private void GiveBack()
    {
        _wanted?.Cancel();
        _wanted = null;
        _asked = default;
        Drop();
    }

    private void Drop()
    {
        if (_picture is null) return;
        _image.Source = null;
        _source.Release(_picture);
        _picture = null;
    }
}
