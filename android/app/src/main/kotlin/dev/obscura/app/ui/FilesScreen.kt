package dev.obscura.app.ui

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
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.crypto.ObscuraVault

/** The vault's files. */
@Composable
fun FilesScreen(model: AppModel, onExport: () -> Unit, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxSize()) {
        Row(
            Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Text(
                if (model.path.isEmpty()) "Vault" else model.path,
                style = MaterialTheme.typography.titleMedium,
                color = Gold.primary,
                maxLines = 1,
                overflow = TextOverflow.StartEllipsis,
                modifier = Modifier.weight(1f),
            )
            if (model.path.isNotEmpty()) TextButton(onClick = model::goUp) { Text("Up") }
            TextButton(onClick = onExport, enabled = model.rows.isNotEmpty() || model.path.isNotEmpty()) { Text("Export") }
        }
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        if (model.rows.isEmpty()) {
            EmptyState(title = "Nothing here yet", detail = "", lockState = LockState.Unlocked)
        } else {
            LazyColumn(Modifier.fillMaxSize()) {
                items(model.rows, key = { it.storedName }) { entry ->
                    FileRow(entry) { model.open(if (model.path.isEmpty()) entry.name else "${model.path}/${entry.name}") }
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
            }
        }
    }
}

@Composable
private fun FileRow(entry: ObscuraVault.Entry, onOpen: () -> Unit) {
    Row(
        Modifier.fillMaxWidth().clickable(enabled = entry.isDirectory, onClick = onOpen).padding(horizontal = 16.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Box(
            Modifier.size(34.dp).clip(RoundedCornerShape(10.dp)).background(if (entry.isDirectory) Gold.veil else MaterialTheme.colorScheme.surfaceVariant),
            contentAlignment = Alignment.Center,
        ) {
            Text(if (entry.isDirectory) "▸" else "◆", color = if (entry.isDirectory) Gold.primary else MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Text(entry.name, style = MaterialTheme.typography.bodyLarge, modifier = Modifier.weight(1f))
    }
}
