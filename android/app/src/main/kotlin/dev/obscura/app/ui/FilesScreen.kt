package dev.obscura.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.slideInVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.obscura.crypto.ObscuraVault

/**
 * The vault browser.
 *
 * Read-only for now: uploading from the phone happens through camera-roll backup, and adding a file
 * picker before that is proven would be a second, less-tested path to the same place.
 *
 * Export is here rather than buried in settings, because "where are my files" and "give me my files"
 * are the same question asked a minute apart.
 */
@Composable
fun FilesScreen(
    path: String,
    entries: List<ObscuraVault.Entry>,
    loading: Boolean,
    error: String?,
    busy: Boolean,
    onOpen: (String) -> Unit,
    onUp: () -> Unit,
    onRetry: () -> Unit,
    onExport: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(modifier.fillMaxSize()) {
        Row(
            modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                if (path.isEmpty()) "Vault" else "/$path",
                style = MaterialTheme.typography.titleMedium,
                color = if (path.isEmpty()) Gold.primary else MaterialTheme.colorScheme.onSurface,
                maxLines = 1,
                overflow = TextOverflow.MiddleEllipsis,
                modifier = Modifier.weight(1f),
            )
            if (path.isNotEmpty()) TextButton(onClick = onUp) { Text("Up") }
            // Greyed while something is already running, and while the folder is empty: an export
            // of nothing produces a valid but pointless archive, and a button that always presses
            // teaches nothing about when it will work.
            TextButton(onClick = onExport, enabled = !busy && !loading && entries.isNotEmpty()) {
                Text("Export")
            }
            InfoBubble(
                title = "What an export gives you",
                label = "about exporting",
                body = listOf(
                    "A ZIP of your files, decrypted, readable by anything. This is the escape hatch: " +
                        "it is what makes the vault a place you keep things rather than a place they " +
                        "get stuck.",
                    "The archive has no protection of its own. You choose where it goes — treat that " +
                        "file the way you would treat the originals, and delete it when you are done.",
                    "Deleted files in the trash are deliberately left out.",
                ),
            )
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        when {
            loading -> Column(
                Modifier.fillMaxSize().padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                SkeletonRow(0.6f)
                SkeletonRow(0.45f)
                SkeletonRow(0.52f)
            }

            error != null -> EmptyState(
                title = "Could not read this folder",
                detail = error,
                lockState = LockState.Denied,
                action = { TextButton(onClick = onRetry) { Text("Try again") } },
            )

            entries.isEmpty() -> EmptyState(
                title = "Nothing here yet",
                detail = "Turn on camera-roll backup, or import from the web console.",
                lockState = LockState.Unlocked,
            )

            else -> LazyColumn(Modifier.fillMaxSize()) {
                itemsIndexed(entries, key = { _, entry -> entry.storedName }) { index, entry ->
                    // Staggered arrival: the list reads as arriving rather than appearing, and it
                    // covers the frame or two a long directory spends laying out.
                    var shown by remember(entry.storedName) { mutableStateOf(false) }
                    androidx.compose.runtime.LaunchedEffect(entry.storedName) {
                        kotlinx.coroutines.delay((index.coerceAtMost(8) * 26).toLong())
                        shown = true
                    }
                    AnimatedVisibility(
                        visible = shown,
                        enter = fadeIn(tween(240)) + slideInVertically(tween(280)) { it / 4 },
                    ) {
                        FileRow(entry, onOpen)
                    }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
            }
        }
    }
}

@Composable
private fun FileRow(entry: ObscuraVault.Entry, onOpen: (String) -> Unit) {
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(enabled = entry.isDirectory) { onOpen(entry.name) }
            .padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(if (entry.isDirectory) Gold.veil else MaterialTheme.colorScheme.surfaceVariant),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                if (entry.isDirectory) "▸" else "◆",
                color = if (entry.isDirectory) Gold.primary else MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Column(Modifier.weight(1f)) {
            Text(entry.name, style = MaterialTheme.typography.bodyLarge)
            Text(
                if (entry.isDirectory) "folder" else "encrypted",
                style = MaterialTheme.typography.labelSmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
    }
}
