package dev.obscura.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.Text
import androidx.compose.material3.SheetValue
import androidx.compose.material3.rememberBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * The "i" bubble.
 *
 * This app has a lot to say and most of it is bad news: purging does not erase, a changed password
 * does not re-key, a lost phrase is unrecoverable, the picker throws away GPS. Every one of those is
 * worth saying and none is worth printing next to the control forever — four sentences of caveat
 * under every switch is how you train someone to read none of it, including the one that mattered.
 *
 * So the screen states the fact and the reasoning sits behind a dot they can tap. The text is not
 * hidden; it is deferred, which is a different thing.
 *
 * A bottom sheet rather than a tooltip, because the explanations here run to a paragraph and a
 * tooltip that needs scrolling is worse than no tooltip. The sheet is also dismissible by swipe,
 * which is the gesture someone reaches for when they have finished reading.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun InfoBubble(
    title: String,
    /** Paragraphs. Kept as a list so the sheet can space them without parsing markup. */
    body: List<String>,
    modifier: Modifier = Modifier,
    /** Names the subject for screen readers: "about purging revisions". */
    label: String = title,
) {
    var open by remember { mutableStateOf(false) }
    val sheetState = rememberBottomSheetState(initialValue = SheetValue.Hidden)

    Row(
        modifier
            .size(22.dp)
            .border(1.dp, Gold.primary.copy(alpha = 0.45f), CircleShape)
            .background(if (open) Gold.primary else androidx.compose.ui.graphics.Color.Transparent, CircleShape)
            .clickable { open = true }
            .semantics { contentDescription = "Show details $label" },
        horizontalArrangement = Arrangement.Center,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            "i",
            color = if (open) MaterialTheme.colorScheme.onPrimary else Gold.primary,
            fontSize = 13.sp,
            fontStyle = FontStyle.Italic,
            fontWeight = FontWeight.SemiBold,
            fontFamily = androidx.compose.ui.text.font.FontFamily.Serif,
            textAlign = TextAlign.Center,
        )
    }

    if (open) {
        ModalBottomSheet(
            onDismissRequest = { open = false },
            sheetState = sheetState,
            containerColor = Ink.n750,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 24.dp, end = 24.dp, bottom = 32.dp)
                    .navigationBarsPadding(),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                    LockGlyph(size = 18.dp)
                    Text(title, style = MaterialTheme.typography.titleMedium, color = Gold.bright)
                }
                body.forEach { paragraph ->
                    Text(
                        paragraph,
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }
    }
}
