using System.Diagnostics;
using Avalonia;
using Avalonia.Animation.Easings;
using Avalonia.Automation.Peers;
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
/// The geometry is identical (a 120×124 design space) and so are the times, so the three read as one
/// product rather than three apps that happen to share a colour.
///
/// The animation is not decoration bolted onto a logo. The parts correspond to the app's state and
/// move the way the real parts would: the shackle swings on the pivot at its right leg, the dial
/// turns while a key is being derived and comes to rest past the gate when it opens, and the driver
/// pins sit dark when locked, hunt while Argon2 is grinding, and drop clear at the shear line when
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

    /// <summary>The light around it. The app icon has none.</summary>
    public bool Glows { get; init; } = true;

    private const double DesignWidth = 120;
    private const double DesignHeight = 124;
    internal const double HeightToWidth = DesignHeight / DesignWidth;

    /// <summary>One turn of the dial while it works.</summary>
    private const double TurnMs = 1500;

    /// <summary>How long a pin takes one way while it hunts, and how much later the next one starts.</summary>
    private const double HuntMs = 900;
    private const double PinDelayMs = 140;

    private const double ShakeMs = 500;

    /// <summary>Where the dial stands while it works and nothing may move: turned, so that it is not the locked one.</summary>
    private const double DialAtWork = 117;

    /// <summary>One part on its way: where it was, where it goes, and how it gets there.</summary>
    private sealed class Part(Easing easing, double milliseconds)
    {
        private double _from;
        private double _to;
        private double _since = double.NegativeInfinity;

        public double At(double now)
        {
            var share = (now - _since) / milliseconds;
            return share >= 1 ? _to : _from + (_to - _from) * easing.Ease(Math.Max(0, share));
        }

        public bool IsMoving(double now) => now - _since < milliseconds;

        public void Go(double from, double to, double now, bool atOnce) =>
            (_from, _to, _since) = (from, to, atOnce || from == to ? double.NegativeInfinity : now);

        public void Go(double to, double now, bool atOnce) => Go(At(now), to, now, atOnce);
    }

    private readonly Part _shackle = new(Motion.Spring, 460);
    private readonly Part _lift = new(Motion.Spring, 460);
    private readonly Part _dial = new(Motion.Out, 900);
    private readonly Part _pins = new(Motion.Spring, 240);
    private readonly Part _lit = new(Motion.Out, 240);
    private readonly Part _glow = new(Motion.Out, 460);

    private static readonly long Started = Stopwatch.GetTimestamp();
    private static double Now => Stopwatch.GetElapsedTime(Started).TotalMilliseconds;

    private double _since = double.NegativeInfinity;
    private bool _moves = true;
    private DispatcherTimer? _timer;

    static LockMark()
    {
        StateProperty.Changed.AddClassHandler<LockMark>((mark, change) => mark.OnStateChanged((LockState)change.OldValue!));
    }

    protected override Size MeasureOverride(Size available)
    {
        var width = double.IsFinite(available.Width) ? available.Width : 48;
        return new Size(width, width * HeightToWidth);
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

    /// <summary>Stands still as soon as every part has arrived. A clock that goes on repaints the same picture sixty times a second.</summary>
    private void Tick(object? sender, EventArgs e)
    {
        InvalidateVisual();
        if (!IsMoving) _timer?.Stop();
    }

    /// <summary>Whether it is painted again and again at the moment. For the tests: at rest it must not be.</summary>
    internal bool IsRepainted => _timer is { IsEnabled: true };

    /// <summary>Whether the picture changes by itself at the moment.</summary>
    internal bool IsMoving => _moves && (State == LockState.Working
        || (State == LockState.Denied && Now - _since < ShakeMs)
        || new[] { _shackle, _lift, _dial, _pins, _lit, _glow }.Any(part => part.IsMoving(Now)));

    private void OnStateChanged(LockState before)
    {
        var now = Now;
        _moves = Motion.IsWanted;
        var atOnce = !_moves;
        // Where the turning dial and the hunting pins have got to is where they go on from.
        var (dial, pins) = before == LockState.Working ? (DialAt(now), PinAt(1, now)) : (_dial.At(now) % 360, _pins.At(now));
        _since = now;

        var isOpen = State == LockState.Unlocked;
        _shackle.Go(State switch { LockState.Unlocked => 32, LockState.Denied => 6, _ => 0 }, now, atOnce);
        _lift.Go(isOpen ? 4 : 0, now, atOnce);
        _pins.Go(pins, isOpen ? 4 : 0, now, atOnce);
        _lit.Go(State is LockState.Unlocked or LockState.Working ? 1 : 0, now, atOnce);
        _glow.Go(State switch { LockState.Unlocked => 1, LockState.Working => 0.7, _ => 0 }, now, atOnce);
        // Always onwards, never back: a dial that turns back looks as if it had changed its mind.
        var rest = isOpen ? 214 : 0;
        if (State == LockState.Working) _dial.Go(dial, dial, now, atOnce: true);
        else _dial.Go(dial, dial <= rest ? rest : rest + 360, now, atOnce);

        _timer?.Start();
        InvalidateVisual();
    }

    private double DialAt(double now) =>
        State != LockState.Working ? _dial.At(now) : _moves ? (_dial.At(now) + (now - _since) / TurnMs * 360) % 360 : DialAtWork;

    private double PinAt(int pin, double now)
    {
        if (State != LockState.Working) return _pins.At(now);
        if (!_moves) return 0;
        var ways = Math.Max(0, now - _since - pin * PinDelayMs) / HuntMs;
        var way = ways % 1;
        return 3 * Motion.Sway.Ease((int)ways % 2 == 0 ? way : 1 - way);
    }

    /// <summary>To and fro, less and less.</summary>
    private double ShakeAt(double now)
    {
        if (State != LockState.Denied || !_moves || now - _since >= ShakeMs) return 0;
        double[] stops = [0, -2, 4, -6, 6, -6, 6, -6, 4, -2, 0];
        var at = (now - _since) / ShakeMs * (stops.Length - 1);
        var stop = (int)at;
        return stops[stop] + (stops[stop + 1] - stops[stop]) * Motion.Sway.Ease(at - stop);
    }

    // ── drawing ──────────────────────────────────────────────────────────────

    private static Color Between(Color from, Color to, double share)
    {
        byte Mix(byte a, byte b) => (byte)Math.Clamp(a + (b - a) * share, 0, 255);
        return Color.FromArgb(Mix(from.A, to.A), Mix(from.R, to.R), Mix(from.G, to.G), Mix(from.B, to.B));
    }

    /// <summary>A soft spot, strongest in its middle.</summary>
    private static RadialGradientBrush Spot(Color color, double strength)
    {
        Color At(double share) => Color.FromArgb((byte)(255 * strength * share), color.R, color.G, color.B);
        return new RadialGradientBrush
        {
            GradientStops = [new(At(1), 0), new(At(0.82), 0.3), new(At(0.42), 0.55), new(At(0.13), 0.78), new(At(0), 1)],
        };
    }

    public override void Render(DrawingContext context)
    {
        var scale = Bounds.Width / DesignWidth;
        if (scale <= 0) return;
        var now = Now;

        double S(double v) => v * scale;
        Point P(double x, double y) => new(x * scale, y * scale);

        using var offset = context.PushTransform(Matrix.CreateTranslation(S(ShakeAt(now)), 0));
        var denied = State == LockState.Denied;
        var edge = denied ? Palette.Danger : Palette.GoldDeep;

        if (Glows)
        {
            context.DrawEllipse(Spot(Palette.Gold, 0.13 + 0.12 * _glow.At(now)), null, P(60, 72), S(104), S(96));
            context.DrawEllipse(Spot(Colors.Black, 0.6), null, P(60, 112), S(46), S(12));
        }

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
                new GradientStop(Palette.CaseLight, 0),
                new GradientStop(Palette.Case, 0.45),
                new GradientStop(Palette.CaseDark, 1),
            ],
        };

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

        // To the right, over the leg that stays in the case. That lifts the free one clear, which is what makes an open
        // lock readable at the size it has in the menu.
        using (context.PushTransform(
                   Matrix.CreateTranslation(-S(82), -S(54 + _lift.At(now))) *
                   Matrix.CreateRotation(_shackle.At(now) * Math.PI / 180) *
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
                   Matrix.CreateRotation(DialAt(now) * Math.PI / 180) *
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
        var pinBrush = new SolidColorBrush(Between(Palette.GoldShadow, Palette.GoldBright, _lit.At(now)));
        for (var pin = 0; pin < 3; pin++)
        {
            context.DrawRectangle(pinBrush, null,
                new RoundedRect(new Rect(P(47 + 11 * pin, 100 + PinAt(pin, now)), new Size(S(4), S(6))), S(2)));
        }
    }

    /// <summary>For a screen reader it is a picture that says how the vault is.</summary>
    protected override AutomationPeer OnCreateAutomationPeer() => new Peer(this);

    private sealed class Peer(LockMark mark) : ControlAutomationPeer(mark)
    {
        protected override AutomationControlType GetAutomationControlTypeCore() => AutomationControlType.Image;
        protected override string? GetNameCore() => mark.State.ToString();
        protected override bool IsContentElementCore() => true;
    }
}
