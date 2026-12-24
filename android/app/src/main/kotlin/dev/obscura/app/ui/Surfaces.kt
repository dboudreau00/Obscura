package dev.obscura.app.ui

import android.provider.Settings
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.IntrinsicSize
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxHeight
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Switch
import androidx.compose.material3.SwitchDefaults
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.scale
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp

/*
 * What every screen is made of: dark panels on a dark ground, lit from above, and one gold button on a page. The same
 * materials as in the web console and in the desktop app.
 */

// ── the ground ───────────────────────────────────────────────────────────────

/** A pool of warm light that stands still. Where it is and how far it reaches is given in dp and in parts of the screen. */
private fun DrawScope.pool(x: Float, y: Float, across: Dp, down: Dp, strength: Float) {
    val center = Offset(size.width * x, size.height * y)
    val radius = across.toPx()
    scale(1f, down / across, center) {
        drawCircle(Brush.radialGradient(0f to Gold.primary.copy(alpha = strength), 1f to Color.Transparent, center = center, radius = radius), radius, center)
    }
}

/** Near black, with warm light from above. Over a closed vault it gathers behind the lock. */
fun Modifier.ground(isClosed: Boolean): Modifier = drawBehind {
    drawRect(Brush.verticalGradient(0f to Ink.n850, 0.82f to Ink.n950))
    pool(0.18f, -0.05f, 553.dp, 357.dp, 0.10f)
    pool(0.98f, 0.12f, 410.dp, 260.dp, 0.06f)
    if (isClosed) pool(0.5f, 0.17f, 420.dp, 273.dp, 0.12f)
}

/** Whether the system asks for nothing to move. */
@Composable
fun rememberStillness(): Boolean {
    val context = LocalContext.current
    return remember { Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f }
}

/** The cards of a new page come up one after the other. With animations turned off in the system they are simply there. */
fun Modifier.rise(order: Int): Modifier = composed {
    val way = remember { Animatable(0f) }
    LaunchedEffect(Unit) { way.animateTo(1f, tween(320, delayMillis = 65 * minOf(order, 5), easing = CubicBezierEasing(0.16f, 1f, 0.3f, 1f))) }
    graphicsLayer {
        alpha = way.value
        translationY = (1 - way.value) * 14.dp.toPx()
    }
}

// ── panels ───────────────────────────────────────────────────────────────────

private val PanelBrush = Brush.linearGradient(0f to Ink.n750, 0.65f to Ink.n800, 1f to Color(0xFF121219))

/** A dark panel with a line of light along its upper edge, off to the left and gone before the corners. */
fun Modifier.panel(shape: Shape, rim: Color = Ink.rim): Modifier = clip(shape).drawWithContent {
    drawContent()
    // Last, because the rim would cover it.
    val inset = 10.dp.toPx()
    drawRect(
        Brush.horizontalGradient(0f to Color(0x31F7CE78), 0.32f to Color(0xACF7CE78), 0.77f to Color.Transparent, startX = inset, endX = size.width - inset),
        Offset(inset, 0f), Size(size.width - 2 * inset, 1.dp.toPx()),
    )
}.background(PanelBrush).border(1.dp, rim, shape)

@Composable
fun ObscuraCard(modifier: Modifier = Modifier, danger: Boolean = false, content: @Composable ColumnScope.() -> Unit) = Column(
    modifier.fillMaxWidth().panel(MaterialTheme.shapes.medium, if (danger) Words.danger.copy(alpha = 0.5f) else Ink.rim).padding(18.dp),
    verticalArrangement = Arrangement.spacedBy(12.dp),
    content = content,
)

/** Something to know before going on. It has its own sign and its own ground, so that it does not depend on its color. */
@Composable
fun Caution(text: String, modifier: Modifier = Modifier) = Row(
    modifier.fillMaxWidth().height(IntrinsicSize.Min).clip(MaterialTheme.shapes.extraSmall).background(Color(0xFF252119)),
) {
    Spacer(Modifier.width(3.dp).fillMaxHeight().background(Gold.bright))
    Icon(ObscuraIcons.warning, contentDescription = null, tint = Words.main, modifier = Modifier.padding(start = 13.dp, top = 15.dp).size(20.dp))
    Text(text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(start = 12.dp, top = 14.dp, end = 14.dp, bottom = 14.dp))
}

// ── text ─────────────────────────────────────────────────────────────────────

/** The name of the app, in metal. It is a sign and not a text, so it has one size, whatever the size of the letters is. */
@Composable
fun Wordmark(size: Dp, modifier: Modifier = Modifier) = Text(
    "OBSCURA",
    style = TextStyle(
        fontFamily = FontFamily.Serif, fontSize = with(LocalDensity.current) { size.toSp() }, letterSpacing = 0.2.em,
        brush = Brush.horizontalGradient(0f to Color(0xFFC79736), 0.45f to Color(0xFFFFEEBC), 0.73f to Gold.primary, 1f to Color(0xFFC69740)),
    ),
    maxLines = 1,
    softWrap = false,
    // The space after the last letter would push the word out of the middle.
    modifier = modifier.padding(start = size * 0.2f),
)

/** What a page is called. */
@Composable
fun PageTitle(text: String, modifier: Modifier = Modifier, onBack: (() -> Unit)? = null, actions: @Composable RowScope.() -> Unit = {}) = Row(
    modifier.fillMaxWidth().heightIn(min = 56.dp), verticalAlignment = Alignment.CenterVertically,
) {
    if (onBack != null) IconAction(ObscuraIcons.back, "Back", onBack, Modifier.offset(x = (-12).dp))
    Text(
        text, style = MaterialTheme.typography.headlineMedium, maxLines = 2, overflow = TextOverflow.Ellipsis,
        modifier = Modifier.weight(1f).semantics { heading() },
    )
    actions()
}

/**
 * A section title, optionally with an info bubble.
 *
 * The bubble sits on the title rather than on the control it explains, so a card has at most one —
 * a screen with six question marks on it has not deferred anything, it has just made the caveats
 * smaller.
 */
@Composable
fun SectionTitle(text: String, modifier: Modifier = Modifier, infoTitle: String? = null, infoBody: List<String> = emptyList()) = Row(
    modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp),
) {
    Text(text, style = MaterialTheme.typography.titleLarge, modifier = Modifier.weight(1f, fill = false).semantics { heading() })
    if (infoTitle != null) InfoBubble(title = infoTitle, body = infoBody, label = "about " + text.replaceFirstChar { it.lowercase() })
}

/** Secondary body text. Used often enough that repeating the colour lookup invites drift. */
@Composable
fun Muted(text: String, modifier: Modifier = Modifier) = Text(text, modifier = modifier, style = MaterialTheme.typography.bodySmall, color = Words.quiet)

/** What a control says about itself in a line of its own. */
@Composable
fun Label(text: String, modifier: Modifier = Modifier) = Text(text, modifier = modifier, style = MaterialTheme.typography.bodyLarge, fontWeight = FontWeight.SemiBold)

// ── buttons ──────────────────────────────────────────────────────────────────

private val Metal = listOf(0f to Color(0xFFFFE4A1), 0.16f to Gold.bright, 0.56f to Gold.primary, 1f to Gold.deep)
private val Off = Color(0xFF292933)
private val OnOff = Color(0xFFBAB6B0)

/** Gold, lit from above, with a bright upper lip and a dark lower one. */
private fun Modifier.metal(shape: Shape, isPressed: Boolean): Modifier = this
    .shadow(if (isPressed) 0.dp else 8.dp, shape, ambientColor = Gold.primary, spotColor = Gold.primary)
    .clip(shape)
    .drawBehind {
        // Six degrees off the vertical, from corner to corner, whatever the width.
        val (across, down) = 0.1045f to 0.9945f
        val way = size.width * across + size.height * down
        val half = Offset(way * across / 2, way * down / 2)
        drawRect(Brush.linearGradient(*Metal.toTypedArray(), start = center - half, end = center + half))
        drawRect(Color(0xFFFFF2C6), size = Size(size.width, 1.dp.toPx()))
        drawRect(Color(0xA1784D10), Offset(0f, size.height - 2.dp.toPx()), Size(size.width, 2.dp.toPx()))
        if (isPressed) drawRect(Color(0x26000000))
    }

/** The one thing to do next. There is one of these on a page. */
@Composable
fun GoldButton(
    text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, icon: ImageVector? = null, shape: Shape = MaterialTheme.shapes.extraSmall,
) {
    val touches = remember { MutableInteractionSource() }
    val isPressed by touches.collectIsPressedAsState()
    Button(
        onClick = onClick, enabled = enabled, shape = shape, interactionSource = touches,
        colors = ButtonDefaults.buttonColors(containerColor = Color.Transparent, contentColor = Gold.ink, disabledContainerColor = Off, disabledContentColor = OnOff),
        border = if (enabled) null else BorderStroke(1.dp, Ink.edge),
        contentPadding = PaddingValues(horizontal = 18.dp, vertical = 8.dp),
        modifier = modifier.heightIn(min = 50.dp).then(if (enabled) Modifier.metal(shape, isPressed) else Modifier),
    ) {
        if (icon != null) Icon(icon, contentDescription = null, modifier = Modifier.padding(end = 9.dp).size(20.dp))
        Text(text, fontWeight = FontWeight.Bold, fontSize = 16.sp)
    }
}

/** Everything that is not the one thing to do next. */
@Composable
fun SecondButton(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true) {
    val shape = MaterialTheme.shapes.extraSmall
    Button(
        onClick = onClick, enabled = enabled, shape = shape, border = BorderStroke(1.dp, Ink.edge),
        colors = ButtonDefaults.buttonColors(containerColor = Color.Transparent, contentColor = Words.main, disabledContainerColor = Off, disabledContentColor = OnOff),
        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 8.dp),
        modifier = modifier.heightIn(min = 48.dp).clip(shape).background(Brush.verticalGradient(listOf(Ink.n700, Color(0xFF191921)))),
    ) { Text(text) }
}

/** Words that do something. */
@Composable
fun Link(text: String, onClick: () -> Unit, modifier: Modifier = Modifier, enabled: Boolean = true, color: Color = Gold.bright, padding: Dp = 6.dp) = TextButton(
    onClick = onClick, enabled = enabled, contentPadding = PaddingValues(horizontal = padding, vertical = 8.dp),
    colors = ButtonDefaults.textButtonColors(contentColor = color, disabledContentColor = Words.quiet),
    modifier = modifier.heightIn(min = 48.dp),
) { Text(text) }

/** A drawing that does something. [says] is what it is called for someone who does not see it. */
@Composable
fun IconAction(icon: ImageVector, says: String, onClick: () -> Unit, modifier: Modifier = Modifier, tint: Color = Words.main) =
    androidx.compose.material3.IconButton(onClick = onClick, modifier = modifier.size(48.dp)) { Icon(icon, contentDescription = says, tint = tint, modifier = Modifier.size(22.dp)) }

/** A line with something to turn on and off. It says so in words as well. */
@Composable
fun SettingRow(title: String, checked: Boolean, detail: String? = null, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth().heightIn(min = 52.dp), verticalAlignment = Alignment.CenterVertically) {
        // Room at the end. Without it the text runs under the switch on a narrow phone.
        Column(Modifier.weight(1f).padding(end = 14.dp, top = 4.dp, bottom = 4.dp)) {
            Label(title)
            if (detail != null) Muted(detail)
        }
        Text(if (checked) "On" else "Off", style = MaterialTheme.typography.bodySmall, fontWeight = FontWeight.SemiBold, modifier = Modifier.padding(end = 10.dp))
        Switch(
            checked = checked, onCheckedChange = onChange,
            colors = SwitchDefaults.colors(
                checkedThumbColor = Color(0xFF181103), checkedTrackColor = Gold.primary, checkedBorderColor = Gold.deep,
                uncheckedThumbColor = Ink.n950, uncheckedTrackColor = Words.quiet, uncheckedBorderColor = Words.quiet,
            ),
        )
    }
}

// ── nothing here ─────────────────────────────────────────────────────────────

/** In the place of a list with nothing in it. */
@Composable
fun EmptyState(title: String, modifier: Modifier = Modifier) = ObscuraCard(modifier) { SectionTitle(title) }

/**
 * The load screen.
 *
 * There is something to wait for: the app looks whether there is a vault, and what kind. The app's first frame is the vault closed, which is the honest
 * state, and every unlock afterwards is that same mark opening.
 */
@Composable
fun SplashScreen(modifier: Modifier = Modifier) = Box(modifier.fillMaxSize(), contentAlignment = Alignment.Center) {
    Column(horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(14.dp)) {
        LockMark(state = LockState.Locked, size = 120.dp)
        Wordmark(28.dp)
        Muted("Opening your storage")
    }
}
