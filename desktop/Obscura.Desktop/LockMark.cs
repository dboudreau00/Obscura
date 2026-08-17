using Avalonia;
using Avalonia.Controls;
using Avalonia.Media;
using Avalonia.Threading;

namespace Obscura.Desktop;

public enum LockState
{
    Locked,
    Working,
    Unlocked,
    Denied,
}

/// <summary>
/// The Obscura mark: a padlock whose mechanism actually moves.
///
/// The third rendering of the same drawing — SVG on the web, Compose Canvas on Android, and this.
/// The geometry is identical (a 120×124 design space) so the three read as one product rather than
/// three apps that happen to share a colour.
///
/// The animation is not decoration bolted onto a logo. The parts correspond to the app's state and
/// move the way the real parts would: the shackle swings on the pivot at its right leg, the dial
/// turns while a key is being derived and comes to rest past the gate when it opens, and the driver
/// pins sit proud when locked, hunt while Argon2 is grinding, and drop clear at the shear line when
/// the vault opens.
///
/// That mapping matters most here. Argon2id at 64 MiB is a real second or two even on a desktop,
/// and a spinner during that time says only "wait" — a lock visibly working through its pins says
/// what is being waited on.
/// </summary>
public sealed class LockMark : Control
{
    public static readonly StyledProperty<LockState> StateProperty =
        AvaloniaProperty.Register<LockMark, LockState>(nameof(State), LockState.Locked);

    public LockState State
    {
        get => GetValue(StateProperty);
        set => SetValue(StateProperty, value);
    }

    private const double DesignWidth = 120;
    private const double DesignHeight = 124;

    // Animated quantities. Driven by one timer rather than by per-property animations so the parts
    // stay in step with each other — a shackle that has finished swinging while the pins are still
    // rising reads as two unrelated animations.
    private double _shackleDegrees;
    private double _pinDrop;
    private double _dialDegrees;
    private double _spin;
    private double _hunt;
    private double _shake;

    private DispatcherTimer? _timer;
    private LockState _renderedState = LockState.Locked;

    static LockMark()
    {
        AffectsRender<LockMark>(StateProperty);
        StateProperty.Changed.AddClassHandler<LockMark>((mark, _) => mark.OnStateChanged());
    }

    public LockMark()
    {
        Width = 48;
        Height = 48 * DesignHeight / DesignWidth;
    }

    protected override void OnAttachedToVisualTree(VisualTreeAttachmentEventArgs e)
    {
        base.OnAttachedToVisualTree(e);
        _timer = new DispatcherTimer(TimeSpan.FromMilliseconds(16), DispatcherPriority.Render, Tick);
        _timer.Start();
    }

    protected override void OnDetachedFromVisualTree(VisualTreeAttachmentEventArgs e)
    {
        // Stopped on detach, not merely paused. A timer left running on a closed view keeps the
        // control alive and repaints something nobody is looking at.
        _timer?.Stop();
        _timer = null;
        base.OnDetachedFromVisualTree(e);
    }

    private void OnStateChanged()
    {
        if (State == LockState.Denied) _shake = 1;
        _renderedState = State;
        InvalidateVisual();
    }

    private void Tick(object? sender, EventArgs e)
    {
        var target = _renderedState switch
        {
            LockState.Unlocked => (Shackle: -32.0, Pins: 1.0),
            LockState.Working => (Shackle: -4.0, Pins: 0.0),
            _ => (Shackle: 0.0, Pins: 0.0),
        };

        // Critically-damped-ish approach: fast at first, settles without overshoot ringing. A spring
        // that visibly bounces on every state change turns a status indicator into a toy.
        _shackleDegrees += (target.Shackle - _shackleDegrees) * 0.18;
        _pinDrop += (target.Pins - _pinDrop) * 0.2;

        var dialTarget = _renderedState == LockState.Unlocked ? 214.0 : 0.0;
        _dialDegrees += (dialTarget - _dialDegrees) * 0.08;

        if (_renderedState == LockState.Working)
        {
            _spin = (_spin + 4) % 360;
            _hunt = 2 + 2 * Math.Sin(Environment.TickCount64 / 140.0);
        }
        else
        {
            _spin = 0;
            _hunt = 0;
        }

        if (_shake > 0) _shake = Math.Max(0, _shake - 0.035);

        InvalidateVisual();
    }

    public override void Render(DrawingContext context)
    {
        var scale = Bounds.Width / DesignWidth;
        if (scale <= 0) return;

        double S(double v) => v * scale;
        Point P(double x, double y) => new(x * scale, y * scale);

        // A damped sine: three shakes that die out, rather than a loop that has to be stopped.
        var wobble = _shake > 0 ? Math.Sin((1 - _shake) * 18) * _shake * 4 * scale : 0;
        using var offset = context.PushTransform(Matrix.CreateTranslation(wobble, 0));

        var denied = _renderedState == LockState.Denied;
        var edge = denied ? Palette.Bad : Palette.GoldDeep;

        var metal = new LinearGradientBrush
        {
            StartPoint = new RelativePoint(0, 0, RelativeUnit.Relative),
            EndPoint = new RelativePoint(1, 1, RelativeUnit.Relative),
            GradientStops =
            [
                new GradientStop(Palette.GoldPale, 0),
                new GradientStop(Palette.Gold, 0.34),
                new GradientStop(Palette.GoldShadow, 0.62),
                new GradientStop(Palette.Gold, 1),
            ],
        };

        var bodyBrush = new LinearGradientBrush
        {
            StartPoint = new RelativePoint(0, 0, RelativeUnit.Relative),
            EndPoint = new RelativePoint(0.4, 1, RelativeUnit.Relative),
            GradientStops =
            [
                new GradientStop(Color.Parse("#241D0E"), 0),
                new GradientStop(Color.Parse("#161208"), 0.45),
                new GradientStop(Color.Parse("#0D0B06"), 1),
            ],
        };

        // Glow behind everything, so an open lock reads as lit rather than merely rotated.
        if (_pinDrop > 0.05)
        {
            var glow = new RadialGradientBrush
            {
                Center = new RelativePoint(0.5, 0.5, RelativeUnit.Relative),
                GradientOrigin = new RelativePoint(0.5, 0.5, RelativeUnit.Relative),
                GradientStops =
                [
                    new GradientStop(Color.FromArgb((byte)(90 * _pinDrop), 227, 178, 60), 0),
                    new GradientStop(Color.FromArgb(0, 227, 178, 60), 1),
                ],
            };
            context.DrawEllipse(glow, null, P(60, 82), S(40), S(32));
        }

        // Shackle. Drawn before the body so the body's top edge hides where the legs enter it —
        // otherwise the open state shows the legs floating free of the case.
        var shackle = new StreamGeometry();
        using (var draw = shackle.Open())
        {
            draw.BeginFigure(P(38, 58), false);
            draw.LineTo(P(38, 44));
            // Two quadratics rather than an arc: the control points put the crown of the loop at
            // exactly y=22, which is what makes it sit flush in the body when closed.
            draw.QuadraticBezierTo(P(38, 22), P(60, 22));
            draw.QuadraticBezierTo(P(82, 22), P(82, 44));
            draw.LineTo(P(82, 58));
            draw.EndFigure(false);
        }

        using (context.PushTransform(
                   Matrix.CreateTranslation(-S(82), -S(54)) *
                   Matrix.CreateRotation(_shackleDegrees * Math.PI / 180) *
                   Matrix.CreateTranslation(S(82), S(54))))
        {
            context.DrawGeometry(null, new Pen(metal, S(9), lineCap: PenLineCap.Round), shackle);
        }

        var body = new RoundedRect(new Rect(P(24, 54), new Size(S(72), S(56))), S(15));
        context.DrawRectangle(bodyBrush, new Pen(new SolidColorBrush(edge), S(1.5)), body);

        context.DrawEllipse(new SolidColorBrush(Palette.Ink950), new Pen(new SolidColorBrush(edge), S(1.5)),
            P(60, 80), S(17.5), S(17.5));

        using (context.PushTransform(
                   Matrix.CreateTranslation(-S(60), -S(80)) *
                   Matrix.CreateRotation((_dialDegrees + _spin) * Math.PI / 180) *
                   Matrix.CreateTranslation(S(60), S(80))))
        {
            var tick = new Pen(new SolidColorBrush(Palette.Gold), S(2), lineCap: PenLineCap.Round);
            for (var i = 0; i < 12; i++)
            {
                var angle = i * Math.PI / 6;
                var inner = i % 3 == 0 ? 10.5 : 12.5;
                context.DrawLine(tick,
                    P(60 + Math.Sin(angle) * inner, 80 - Math.Cos(angle) * inner),
                    P(60 + Math.Sin(angle) * 15, 80 - Math.Cos(angle) * 15));
            }

            // The index mark. Without it a rotating ring of ticks has no readable position, and the
            // whole point is that it comes to rest somewhere.
            var notch = new StreamGeometry();
            using (var draw = notch.Open())
            {
                draw.BeginFigure(P(60, 62.5), true);
                draw.LineTo(P(63.4, 68.1));
                draw.LineTo(P(56.6, 68.1));
                draw.EndFigure(true);
            }
            context.DrawGeometry(new SolidColorBrush(Palette.GoldBright), null, notch);
        }

        // Driver pins, in the gap between the dial and the bottom of the case: the dial ends at
        // y=97.5 and the body at y=110, so a 6-unit pin at y=100 still has room to drop 4 without
        // crossing the rim. At 9 units they overhung the body and read as drips rather than pins.
        var pinBrush = new SolidColorBrush(_pinDrop > 0.5 ? Palette.GoldBright : Palette.GoldShadow);
        foreach (var x in new[] { 47.0, 58.0, 69.0 })
        {
            context.DrawRectangle(pinBrush, null,
                new RoundedRect(new Rect(P(x, 100 + _pinDrop * 4 + _hunt), new Size(S(4), S(6))), S(2)));
        }
    }
}
