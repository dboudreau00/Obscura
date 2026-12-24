package dev.obscura.app.ui

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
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
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp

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

    // Small to look at, and as large to touch as everything else: Compose gives what is smaller than 48 dp the room around it.
    Box(
        modifier.size(26.dp).clip(CircleShape).background(Ink.n700).border(1.dp, Ink.edge, CircleShape)
            .clickable(role = Role.Button) { open = true }.semantics { contentDescription = "Show details $label" },
        contentAlignment = Alignment.Center,
    ) {
        // A sign in a circle, which has one size.
        val size = with(LocalDensity.current) { 13.dp.toSp() }
        Text("i", fontSize = size, lineHeight = size * 1.15f, fontStyle = FontStyle.Italic, fontWeight = FontWeight.SemiBold, fontFamily = FontFamily.Serif)
    }

    if (open) {
        ModalBottomSheet(
            onDismissRequest = { open = false },
            sheetState = sheetState,
            containerColor = Ink.n750,
            contentColor = Words.main,
        ) {
            Column(
                Modifier
                    .fillMaxWidth()
                    .padding(start = 24.dp, end = 24.dp, bottom = 32.dp)
                    .navigationBarsPadding(),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(title, style = MaterialTheme.typography.titleLarge)
                body.forEach { paragraph ->
                    Text(
                        paragraph,
                        style = MaterialTheme.typography.bodyMedium,
                        color = Words.quiet,
                    )
                }
            }
        }
    }
}
