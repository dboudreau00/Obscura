package dev.obscura.app.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.Spring
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Rect
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathOperation
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlin.math.cos
import kotlin.math.sin

/**
 * The Obscura mark: a padlock whose mechanism actually moves.
 *
 * The Compose twin of `apps/web/src/LockMark.tsx`, drawn on a Canvas rather than in SVG but built
 * from the same parts and the same geometry, because the two apps have to look like one product.
 *
 * The animation is not decoration bolted onto a logo — the parts correspond to the app's state and
 * move the way the real parts would:
 *
 * - the **shackle** swings on the pivot at its right leg, as a padlock does, rather than levitating;
 * - the **dial** turns while a key is being derived and comes to rest past the gate when it opens;
 * - the **driver pins** sit proud when locked, hunt while Argon2 is grinding, and drop clear at the
 *   shear line when the vault opens.
 *
 * That mapping is the point. Argon2id at 32 MiB takes a real second or two on a phone, and a spinner
 * during that time says only "wait"; a lock visibly working through its pins says *what* is being
 * waited on. [LockState.Denied] exists for the same reason — a failed unlock should read as a lock
 * refusing to open, not as a form validation error.
 */
enum class LockState { Locked, Working, Unlocked, Denied }

/** Design-space geometry, matching the web mark's 120×124 viewBox. */
private const val VB_W = 120f
private const val VB_H = 124f

@Composable
fun LockMark(
    state: LockState,
    modifier: Modifier = Modifier,
    size: Dp = 48.dp,
) {
    // Angles and offsets are animated rather than swapped, so an unlock that fails halfway back to
    // locked interrupts cleanly instead of snapping.
    val shackle = remember { Animatable(0f) }
    val pins = remember { Animatable(0f) }
    val dial = remember { Animatable(0f) }
    val shake = remember { Animatable(0f) }

    // Composed only while working, not merely *read* only while working.
    //
    // An infinite transition animates for as long as it is in the composition, so hoisting these to
    // the top meant every mark on screen — the top bar, the empty state, each nav icon — was
    // redrawing at frame rate forever, with a gradient fill, for an animation nobody could see. On a
    // phone that is battery; on the software renderer it was enough to take the emulator down.
    val working = state == LockState.Working
    val freeSpin = if (working) dialSpin() else 0f
    val hunt = if (working) pinHunt() else 0f

    LaunchedEffect(state) {
        when (state) {
            LockState.Locked -> {
                shackle.animateTo(0f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessLow))
                pins.animateTo(0f, tween(220))
            }
            LockState.Working -> {
                // The shackle strains a little while the key is being derived, and stays there.
                shackle.animateTo(-4f, tween(300))
            }
            LockState.Unlocked -> {
                pins.animateTo(1f, tween(220))
                dial.animateTo(dial.value + 214f, tween(900))
                shackle.animateTo(-32f, spring(Spring.DampingRatioMediumBouncy, Spring.StiffnessLow))
            }
            LockState.Denied -> {
                // Two strains against the body and a drop back. A lock refusing to open, not a
                // dialog: the motion is the error message.
                shackle.animateTo(-9f, tween(90))
                shackle.animateTo(0f, tween(120))
                shackle.animateTo(-6f, tween(80))
                shackle.animateTo(0f, spring(Spring.DampingRatioHighBouncy, Spring.StiffnessMedium))
            }
        }
    }

    LaunchedEffect(state) {
        if (state == LockState.Denied) {
            shake.snapTo(0f)
            shake.animateTo(1f, tween(460))
        } else {
            shake.snapTo(0f)
        }
    }

    val metal = Brush.linearGradient(
        0f to Gold.pale,
        0.34f to Gold.primary,
        0.62f to Gold.shadow,
        1f to Gold.primary,
    )
    val bodyBrush = Brush.verticalGradient(
        0f to Color(0xFF241D0E),
        0.45f to Color(0xFF161208),
        1f to Color(0xFF0D0B06),
    )
    val edge = if (state == LockState.Denied) ObscuraStatus.bad else Gold.deep

    Canvas(modifier.size(size, size * (VB_H / VB_W))) {
        val scale = this.size.width / VB_W
        // A damped sine: three shakes that die out, rather than a loop that has to be stopped.
        val wobble =
            if (shake.value in 0.001f..0.999f) {
                sin(shake.value * 18f) * (1f - shake.value) * 4f * scale
            } else {
                0f
            }

        translate(left = wobble) {
            drawLock(
                scale = scale,
                shackleDegrees = shackle.value,
                pinDrop = pins.value,
                dialDegrees = dial.value + freeSpin,
                pinHunt = hunt,
                glow = if (state == LockState.Unlocked) 0.5f else 0f,
                metal = metal,
                bodyBrush = bodyBrush,
                edge = edge,
            )
        }
    }
}

/** The dial's free rotation while a key is being derived. */
@Composable
private fun dialSpin(): Float {
    val transition = rememberInfiniteTransition(label = "dial")
    val value by transition.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(tween(1500, easing = LinearEasing)),
        label = "freeSpin",
    )
    return value
}

/** Pins hunting for the shear line. */
@Composable
private fun pinHunt(): Float {
    val transition = rememberInfiniteTransition(label = "pins")
    val value by transition.animateFloat(
        initialValue = 0f,
        targetValue = 3f,
        animationSpec = infiniteRepeatable(tween(900), repeatMode = RepeatMode.Reverse),
        label = "hunt",
    )
    return value
}

private fun DrawScope.drawLock(
    scale: Float,
    shackleDegrees: Float,
    pinDrop: Float,
    dialDegrees: Float,
    pinHunt: Float,
    glow: Float,
    metal: Brush,
    bodyBrush: Brush,
    edge: Color,
) {
    fun p(x: Float, y: Float) = Offset(x * scale, y * scale)
    fun s(v: Float) = v * scale

    if (glow > 0f) {
        drawCircle(
            brush = Brush.radialGradient(
                0f to Gold.primary.copy(alpha = glow * 0.55f),
                1f to Color.Transparent,
                center = p(60f, 82f),
                radius = s(46f),
            ),
            radius = s(46f),
            center = p(60f, 82f),
        )
    }

    // Shackle. Drawn before the body so the body's top edge hides where the legs enter it —
    // otherwise the open state shows the legs floating free of the case.
    rotate(degrees = shackleDegrees, pivot = p(82f, 54f)) {
        val shackle = Path().apply {
            moveTo(s(38f), s(58f))
            lineTo(s(38f), s(44f))
            // Two quadratics rather than an arcTo: the control points put the crown of the loop at
            // exactly y=22, which is what makes it sit flush in the body when closed.
            quadraticTo(s(38f), s(22f), s(60f), s(22f))
            quadraticTo(s(82f), s(22f), s(82f), s(44f))
            lineTo(s(82f), s(58f))
        }
        drawPath(shackle, metal, style = Stroke(width = s(9f), cap = StrokeCap.Round))
    }

    drawRoundRect(
        brush = bodyBrush,
        topLeft = p(24f, 54f),
        size = Size(s(72f), s(56f)),
        cornerRadius = androidx.compose.ui.geometry.CornerRadius(s(15f), s(15f)),
    )
    drawRoundRect(
        color = edge,
        topLeft = p(24f, 54f),
        size = Size(s(72f), s(56f)),
        cornerRadius = androidx.compose.ui.geometry.CornerRadius(s(15f), s(15f)),
        style = Stroke(width = s(1.5f)),
    )

    // Dial well.
    drawCircle(color = Color(0xFF07070A), radius = s(17.5f), center = p(60f, 80f))
    drawCircle(color = edge, radius = s(17.5f), center = p(60f, 80f), style = Stroke(width = s(1.5f)))

    rotate(degrees = dialDegrees, pivot = p(60f, 80f)) {
        for (i in 0 until 12) {
            val angle = i * Math.PI.toFloat() / 6f
            val inner = if (i % 3 == 0) 10.5f else 12.5f
            drawLine(
                color = Gold.primary,
                start = p(60f + sin(angle) * inner, 80f - cos(angle) * inner),
                end = p(60f + sin(angle) * 15f, 80f - cos(angle) * 15f),
                strokeWidth = s(2f),
                cap = StrokeCap.Round,
            )
        }
        // The index mark. Without it a rotating ring of ticks has no readable position, and the
        // whole point is that it comes to rest somewhere.
        val notch = Path().apply {
            moveTo(s(60f), s(62.5f))
            lineTo(s(63.4f), s(68.1f))
            lineTo(s(56.6f), s(68.1f))
            close()
        }
        drawPath(notch, Gold.bright)
    }

    // Driver pins, in the gap between the dial and the bottom of the case: the dial ends at y=97.5
    // and the body at y=110, so a 6-unit pin at y=100 still has room to drop 4 without crossing the
    // rim. At 9 units they overhung the body and read as drips rather than pins.
    val pinColor = if (pinDrop > 0.5f) Gold.bright else Gold.shadow
    for (x in listOf(47f, 58f, 69f)) {
        drawRoundRect(
            color = pinColor,
            topLeft = p(x, 100f + pinDrop * 4f + pinHunt),
            size = Size(s(4f), s(6f)),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(s(2f), s(2f)),
        )
    }
}

/**
 * The mark alone, for the launcher icon and the splash — no dial, no pins, just the silhouette.
 *
 * A 48dp launcher icon cannot show a twelve-tick dial; at that size it turns into a grey smudge.
 * This is the same shape with the detail removed rather than a different logo.
 */
@Composable
fun LockGlyph(modifier: Modifier = Modifier, size: Dp = 32.dp, tint: Color = Gold.primary) {
    Canvas(modifier.size(size, size * (VB_H / VB_W))) {
        val scale = this.size.width / VB_W
        fun s(v: Float) = v * scale

        val shackle = Path().apply {
            moveTo(s(38f), s(58f))
            lineTo(s(38f), s(44f))
            quadraticTo(s(38f), s(22f), s(60f), s(22f))
            quadraticTo(s(82f), s(22f), s(82f), s(44f))
            lineTo(s(82f), s(58f))
        }
        drawPath(shackle, tint, style = Stroke(width = s(9f), cap = StrokeCap.Round))

        val body = Path().apply {
            addRoundRect(
                androidx.compose.ui.geometry.RoundRect(
                    Rect(Offset(s(24f), s(54f)), Size(s(72f), s(56f))),
                    androidx.compose.ui.geometry.CornerRadius(s(15f), s(15f)),
                ),
            )
        }
        val keyhole = Path().apply {
            addOval(Rect(Offset(s(53f), s(72f)), Size(s(14f), s(14f))))
            addRect(Rect(Offset(s(56.5f), s(80f)), Size(s(7f), s(16f))))
        }
        drawPath(Path().apply { op(body, keyhole, PathOperation.Difference) }, tint)
    }
}
