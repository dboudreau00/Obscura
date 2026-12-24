package dev.obscura.app.ui

import android.text.format.Formatter
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.crypto.TrashItem

/** Deleted files, on their way back or out. */
@Composable
fun TrashScreen(model: AppModel, modifier: Modifier = Modifier) {
    var purged by remember { mutableStateOf<List<TrashItem>?>(null) }
    val items = model.trash
    // Asked for again when something else was still going on.
    LaunchedEffect(items == null && model.work == null) { if (items == null) model.openTrash() }

    Column(modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Trash", style = MaterialTheme.typography.titleMedium, color = Gold.primary, modifier = Modifier.weight(1f))
            TextButton(onClick = { purged = items }, enabled = !items.isNullOrEmpty()) { Text("Empty the trash") }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
        when {
            items == null -> Unit
            items.isEmpty() -> EmptyState(title = "The trash is empty", detail = "", lockState = LockState.Unlocked)
            else -> LazyColumn(Modifier.fillMaxSize()) {
                items(items, key = { it.id }) { item ->
                    TrashRow(item, onRestore = { model.restore(listOf(item)) }, onPurge = { purged = listOf(item) })
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
            }
        }
    }

    purged?.let { chosen ->
        ConfirmDialog(
            title = if (chosen.size == 1) "Delete this file for good?" else "Delete ${chosen.size} files for good?",
            text = if (chosen.size == 1) "It cannot be brought back, not even by you." else "They cannot be brought back, not even by you.",
            confirm = "Delete for good",
            onDismiss = { purged = null },
        ) { model.purge(chosen) }
    }
}

@Composable
private fun TrashRow(item: TrashItem, onRestore: () -> Unit, onPurge: () -> Unit) {
    // A file whose record is lost is still a file. It comes back under a name of its own.
    val path = item.originalPath ?: "Unknown name (${item.id})"
    Column(Modifier.fillMaxWidth().padding(start = 16.dp, top = 10.dp, end = 8.dp)) {
        Text(path.substringAfterLast('/'), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
        val size = Formatter.formatShortFileSize(LocalContext.current, item.size)
        val deleted = item.deletedAt?.let { ", deleted ${dateOf(it.toEpochMilli())}" }.orEmpty()
        Muted("${path.substringBeforeLast('/', "Vault")}, $size$deleted")
        Row(Modifier.align(Alignment.End), horizontalArrangement = Arrangement.spacedBy(4.dp)) {
            TextButton(onClick = onPurge) { Text("Delete for good") }
            TextButton(onClick = onRestore) { Text("Restore") }
        }
    }
}
