package dev.obscura.app.ui

import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.StartOffset
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.layout.size
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.drawscope.rotate
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.lerp
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import kotlinx.coroutines.launch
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

/** A little too far and back, for the parts of the lock. */
private val Spring = CubicBezierEasing(0.34f, 1.4f, 0.64f, 1f)
private val Out = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)
private val Sway = CubicBezierEasing(0.65f, 0f, 0.35f, 1f)

/** Where the dial stands while it works and nothing may move: turned, so that it is not the locked one. */
private const val DIAL_AT_WORK = 117f

@Composable
fun LockMark(
    state: LockState,
    modifier: Modifier = Modifier,
    size: Dp = 48.dp,
) {
    // Angles and offsets are animated rather than swapped, so an unlock that fails halfway back to
    // locked interrupts cleanly instead of snapping.
    val isOpen = state == LockState.Unlocked
    val shackle = remember { Animatable(if (isOpen) 32f else 0f) }
    val pins = remember { Animatable(if (isOpen) 4f else 0f) }
    val lit = remember { Animatable(if (isOpen) 1f else 0f) }
    val dial = remember { Animatable(if (isOpen) 214f else 0f) }
    val shake = remember { Animatable(0f) }
    val isStill = rememberStillness()

    // Composed only while working, not merely *read* only while working.
    //
    // An infinite transition animates for as long as it is in the composition, so hoisting these to
    // the top meant every mark on screen — the top bar, the empty state, each nav icon — was
    // redrawing at frame rate forever, with a gradient fill, for an animation nobody could see. On a
    // phone that is battery; on the software renderer it was enough to take the emulator down.
    val working = state == LockState.Working
    val spin = if (working && !isStill) dialSpin() else 0f
    val hunt = if (working && !isStill) (0..2).map { pinHunt(it) } else listOf(0f, 0f, 0f)

    // The same times as on the web and on the desktop. With animations turned off in the system each of these is there at once.
    LaunchedEffect(state) {
        launch { shackle.animateTo(when (state) { LockState.Unlocked -> 32f; LockState.Denied -> 6f; else -> 0f }, tween(460, easing = Spring)) }
        launch { pins.animateTo(if (isOpen) 4f else 0f, tween(240, easing = Spring)) }
        launch { lit.animateTo(if (isOpen || working) 1f else 0f, tween(240)) }
        if (working) return@LaunchedEffect
        launch { dial.animateTo(if (isOpen) 214f else 0f, tween(900, easing = Out)) }
        shake.snapTo(0f)
        // Against the case and back. A lock refusing to open, not a dialog: the motion is the error message.
        if (state == LockState.Denied) {
            shake.animateTo(0f, keyframes {
                durationMillis = 500
                listOf(-2f, 4f, -6f, 6f, -6f, 6f, -6f, 4f, -2f).forEachIndexed { index, to -> to at 50 * (index + 1) using Sway }
            })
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
    val edge = if (state == LockState.Denied) Words.danger else Gold.deep
    val says = "$state"

    Canvas(modifier.size(size, size * (VB_H / VB_W)).semantics { contentDescription = says }) {
        val scale = this.size.width / VB_W
        translate(left = shake.value * scale) {
            drawLock(
                scale = scale,
                shackleDegrees = shackle.value,
                lift = shackle.value / 8f,
                pins = hunt.map { it + pins.value },
                pinColor = lerp(Gold.shadow, Gold.bright, lit.value),
                dialDegrees = if (working && isStill) DIAL_AT_WORK else dial.value + spin,
                glow = 0.13f + 0.12f * lit.value,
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

/** Pins hunting for the shear line, one a little after the other. */
@Composable
private fun pinHunt(pin: Int): Float {
    val transition = rememberInfiniteTransition(label = "pins")
    val value by transition.animateFloat(
        initialValue = 0f,
        targetValue = 3f,
        animationSpec = infiniteRepeatable(tween(900, easing = Sway), RepeatMode.Reverse, StartOffset(140 * pin)),
        label = "hunt",
    )
    return value
}

private fun DrawScope.drawLock(
    scale: Float,
    shackleDegrees: Float,
    lift: Float,
    pins: List<Float>,
    pinColor: Color,
    dialDegrees: Float,
    glow: Float,
    metal: Brush,
    bodyBrush: Brush,
    edge: Color,
) {
    fun p(x: Float, y: Float) = Offset(x * scale, y * scale)
    fun s(v: Float) = v * scale

    // The light around it, and what it throws on the ground.
    fun spot(color: Color, strength: Float, center: Offset, across: Float, down: Float) = scale(1f, down / across, center) {
        drawCircle(
            Brush.radialGradient(
                0f to color.copy(alpha = strength), 0.3f to color.copy(alpha = strength * 0.82f), 0.55f to color.copy(alpha = strength * 0.42f),
                0.78f to color.copy(alpha = strength * 0.13f), 1f to Color.Transparent, center = center, radius = s(across),
            ),
            s(across), center,
        )
    }
    spot(Gold.primary, glow, p(60f, 72f), 104f, 96f)
    spot(Color.Black, 0.6f, p(60f, 112f), 46f, 12f)

    // Shackle. Drawn before the body so the body's top edge hides where the legs enter it —
    // otherwise the open state shows the legs floating free of the case.
    // To the right, over the leg that stays in the case. That lifts the free one clear, which is what makes an open lock
    // readable at the size it has over the files.
    rotate(degrees = shackleDegrees, pivot = p(82f, 54f)) {
        val shackle = Path().apply {
            moveTo(s(38f), s(58f - lift))
            lineTo(s(38f), s(44f - lift))
            // Two quadratics rather than an arcTo: the control points put the crown of the loop at
            // exactly y=22, which is what makes it sit flush in the body when closed.
            quadraticTo(s(38f), s(22f - lift), s(60f), s(22f - lift))
            quadraticTo(s(82f), s(22f - lift), s(82f), s(44f - lift))
            lineTo(s(82f), s(58f - lift))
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
    pins.forEachIndexed { index, drop ->
        drawRoundRect(
            color = pinColor,
            topLeft = p(47f + 11f * index, 100f + drop),
            size = Size(s(4f), s(6f)),
            cornerRadius = androidx.compose.ui.geometry.CornerRadius(s(2f), s(2f)),
        )
    }
}
