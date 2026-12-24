package dev.obscura.app.ui

import android.text.format.Formatter
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.Kind
import dev.obscura.crypto.TrashItem

/** Deleted files, on their way back or out. */
@Composable
fun TrashScreen(model: AppModel, chosen: List<TrashItem>, onChoose: (TrashItem) -> Unit, onPurge: (List<TrashItem>) -> Unit, modifier: Modifier = Modifier) {
    val items = model.trash
    // Asked for again when something else was still going on.
    LaunchedEffect(items == null && model.work == null) { if (items == null) model.openTrash() }

    LazyColumn(modifier.fillMaxSize(), contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 20.dp)) {
        item(key = "title") {
            PageTitle("Trash") { if (!items.isNullOrEmpty()) Link("Empty the trash", { onPurge(items) }, color = Words.danger) }
        }
        if (items != null && items.isEmpty()) item(key = "empty") { EmptyState("The trash is empty", Modifier.padding(top = 8.dp)) }
        items(items.orEmpty(), key = { it.id }) { item ->
            // A file whose record is lost is still a file. It comes back under a name of its own.
            val path = item.originalPath ?: "Unknown name (${item.id})"
            val name = path.substringAfterLast('/')
            val size = Formatter.formatShortFileSize(LocalContext.current, item.size)
            val deleted = item.deletedAt?.let { ", deleted ${dateOf(it.toEpochMilli())}" }.orEmpty()
            val choose = { onChoose(item) }
            Line(iconOf(Kind.of(name)), false, name, "${path.substringBeforeLast('/', "Vault")}, $size$deleted", chosen.any { it.id == item.id }, choose, choose) {
                MoreButton(
                    name,
                    listOf(
                        MenuEntry("Restore", ObscuraIcons.restore, { model.restore(listOf(item)) }),
                        MenuEntry("Delete for good", ObscuraIcons.trash, { onPurge(listOf(item)) }, isDanger = true),
                    ),
                )
            }
            HorizontalDivider(color = Ink.line)
        }
    }
}

/** What can be done with what is chosen in the trash. */
@Composable
fun TrashBar(chosen: List<TrashItem>, onRestore: () -> Unit, onPurge: () -> Unit, onClose: () -> Unit) = Column(Modifier.fillMaxWidth().bar()) {
    Row(Modifier.padding(start = 20.dp, top = 6.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(
            chosen.singleOrNull()?.originalPath?.substringAfterLast('/') ?: "${chosen.size} chosen",
            style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
        )
        IconAction(ObscuraIcons.close, "Choose nothing", onClose)
    }
    Row(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 8.dp)) {
        val shape = MaterialTheme.shapes.extraSmall
        BarItem(ObscuraIcons.restore, "Restore", Gold.bright, Modifier.clip(shape).clickable(role = Role.Button, onClick = onRestore))
        BarItem(ObscuraIcons.trash, "Delete for good", Words.danger, Modifier.clip(shape).clickable(role = Role.Button, onClick = onPurge))
    }
}

@Composable
fun PurgeDialog(chosen: List<TrashItem>, onDismiss: () -> Unit, onPurge: () -> Unit) = ConfirmDialog(
    title = if (chosen.size == 1) "Delete this file for good?" else "Delete ${chosen.size} files for good?",
    text = if (chosen.size == 1) "It cannot be brought back, not even by you." else "They cannot be brought back, not even by you.",
    confirm = "Delete for good",
    onDismiss = onDismiss,
    onConfirm = onPurge,
)
