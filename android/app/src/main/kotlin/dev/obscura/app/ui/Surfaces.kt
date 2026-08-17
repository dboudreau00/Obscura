package dev.obscura.app.ui

import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Card
import androidx.compose.material3.CardDefaults
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/**
 * The shared surfaces both apps' screens are built from.
 *
 * Kept in one file so a spacing or border decision is made once. The web console's `.panel` is the
 * same idea in CSS: a dark card with a single gold hairline along its top edge, which is what stops
 * a stack of dark rectangles from reading as one undifferentiated slab.
 */

/** A dark card with a gold hairline along the top. */
@Composable
fun ObscuraCard(
    modifier: Modifier = Modifier,
    accent: Boolean = false,
    danger: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val hairline = when {
        danger -> Brush.horizontalGradient(
            0f to Color.Transparent,
            0.5f to ObscuraStatus.bad.copy(alpha = 0.55f),
            1f to Color.Transparent,
        )
        else -> Brush.horizontalGradient(
            0f to Color.Transparent,
            0.22f to Gold.primary.copy(alpha = if (accent) 0.7f else 0.45f),
            0.6f to Gold.primary.copy(alpha = 0.12f),
            1f to Color.Transparent,
        )
    }

    Card(
        modifier = modifier.fillMaxWidth(),
        shape = MaterialTheme.shapes.medium,
        colors = CardDefaults.cardColors(
            containerColor = if (accent) Ink.n750 else MaterialTheme.colorScheme.surface,
        ),
    ) {
        Box(Modifier.fillMaxWidth().height(1.dp).background(hairline))
        Column(
            Modifier.padding(18.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
            content = content,
        )
    }
}

/**
 * A section title, optionally with an info bubble.
 *
 * The bubble sits on the title rather than on the control it explains, so a card has at most one —
 * a screen with six question marks on it has not deferred anything, it has just made the caveats
 * smaller.
 */
@Composable
fun SectionTitle(
    text: String,
    modifier: Modifier = Modifier,
    infoTitle: String? = null,
    infoBody: List<String> = emptyList(),
) {
    Row(
        modifier.fillMaxWidth(),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(text, style = MaterialTheme.typography.titleMedium)
        if (infoTitle != null) InfoBubble(title = infoTitle, body = infoBody, label = text.lowercase())
    }
}

/** Secondary body text. Used often enough that repeating the colour lookup invites drift. */
@Composable
fun Muted(text: String, modifier: Modifier = Modifier) {
    Text(
        text,
        modifier = modifier,
        style = MaterialTheme.typography.bodySmall,
        color = MaterialTheme.colorScheme.onSurfaceVariant,
    )
}

/** An empty state: the mark, a line about what is missing, and what to do about it. */
@Composable
fun EmptyState(
    title: String,
    detail: String,
    modifier: Modifier = Modifier,
    lockState: LockState = LockState.Locked,
    action: (@Composable () -> Unit)? = null,
) {
    Column(
        modifier.fillMaxSize().padding(32.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp, Alignment.CenterVertically),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        LockMark(state = lockState, size = 56.dp)
        Text(title, style = MaterialTheme.typography.titleMedium, textAlign = TextAlign.Center)
        Text(
            detail,
            style = MaterialTheme.typography.bodySmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.Center,
        )
        action?.invoke()
    }
}

/**
 * The load screen.
 *
 * There is genuinely something to wait for — the last-used storage backend is reconnected and, on
 * a filesystem vault, the manifest is read off disk — so this is not a delay invented to show a
 * logo. The shackle seats itself into the body on arrival: the app's first frame is the vault
 * closing, which is the honest state, and every unlock afterwards is that same mark opening.
 */
@Composable
fun SplashScreen(modifier: Modifier = Modifier) {
    val shimmer = rememberInfiniteTransition(label = "splash")
    val alpha by shimmer.animateFloat(
        initialValue = 0.45f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(tween(1400, easing = LinearEasing), RepeatMode.Reverse),
        label = "splashAlpha",
    )

    Box(
        modifier
            .fillMaxSize()
            .background(
                Brush.radialGradient(
                    0f to Ink.n850,
                    1f to Ink.n950,
                ),
            ),
        contentAlignment = Alignment.Center,
    ) {
        Column(
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(22.dp),
        ) {
            LockMark(state = LockState.Locked, size = 96.dp)
            Text(
                "OBSCURA",
                style = MaterialTheme.typography.displaySmall,
                color = Gold.primary,
            )
            Text(
                "Opening your storage",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = alpha),
            )
        }
    }
}

/** A shimmering placeholder row, for lists that are still loading. */
@Composable
fun SkeletonRow(widthFraction: Float, modifier: Modifier = Modifier) {
    val shimmer = rememberInfiniteTransition(label = "skeleton")
    val shift by shimmer.animateFloat(
        initialValue = -1f,
        targetValue = 2f,
        animationSpec = infiniteRepeatable(tween(1400, easing = LinearEasing)),
        label = "shift",
    )
    Box(
        modifier
            .fillMaxWidth(widthFraction)
            .height(14.dp)
            .clip(RoundedCornerShape(7.dp))
            .background(
                Brush.horizontalGradient(
                    0f to Ink.n800,
                    (shift.coerceIn(0f, 1f)) to Ink.n750,
                    1f to Ink.n800,
                ),
            ),
    )
}

/** A small status pill: a coloured dot and a word. */
@Composable
fun StatusPill(text: String, colour: Color, modifier: Modifier = Modifier) {
    Row(
        modifier
            .clip(RoundedCornerShape(999.dp))
            .background(colour.copy(alpha = 0.12f))
            .padding(horizontal = 12.dp, vertical = 5.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(Modifier.size(7.dp).clip(RoundedCornerShape(999.dp)).background(colour))
        Text(text, style = MaterialTheme.typography.labelMedium, color = colour)
    }
}
