package dev.obscura.app.ui

import android.text.format.Formatter
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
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
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.Button
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Row
import dev.obscura.app.Kind
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** The vault's files: looking through them, putting some in, taking one out, and tidying up. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun FilesScreen(model: AppModel, onAdd: () -> Unit, onSave: (Row) -> Unit, onRename: (Row) -> Unit, modifier: Modifier = Modifier) {
    var searching by remember { mutableStateOf(false) }
    var naming by remember { mutableStateOf(false) }

    Column(modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                model.searched?.let { "\"$it\"" } ?: model.path.ifEmpty { "Vault" },
                style = MaterialTheme.typography.titleMedium,
                color = Gold.primary,
                maxLines = 1,
                overflow = TextOverflow.StartEllipsis,
                modifier = Modifier.weight(1f),
            )
            if (model.path.isNotEmpty() || model.searched != null) TextButton(onClick = model::goUp) { Text(if (model.searched != null) "Back" else "Up") }
            TextButton(onClick = { searching = !searching }) { Text("Search") }
            TextButton(onClick = { naming = true }, enabled = model.searched == null) { Text("New folder") }
        }
        if (searching) {
            SearchField { text ->
                searching = false
                model.search(text)
            }
        }
        if (model.unreadable.isNotEmpty()) Unreadable(model.unreadable)
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)

        PullToRefreshBox(isRefreshing = false, onRefresh = model::refresh, modifier = Modifier.weight(1f)) {
            LazyColumn(Modifier.fillMaxSize()) {
                if (model.path.isEmpty() && model.searched == null) item(key = "latest photos") { LatestPhotos(model, onSave, Modifier.padding(horizontal = 16.dp)) }
                if (model.rows.isEmpty()) {
                    item {
                        EmptyState(
                            title = if (model.searched != null) "Nothing with that name" else "Nothing here yet",
                            detail = "",
                            lockState = LockState.Unlocked,
                            modifier = Modifier.fillParentMaxSize(),
                        )
                    }
                }
                items(model.rows, key = { it.path }) { row ->
                    FileRow(
                        row,
                        showFolder = model.searched != null,
                        count = if (row.entry.isDirectory) model.index?.countIn(row.path) else null,
                        isChosen = model.chosen.any { it.path == row.path },
                        onOpen = {
                            when {
                                model.chosen.isNotEmpty() -> model.choose(row)
                                row.kind == Kind.FOLDER -> model.open(row.path)
                                row.kind == Kind.OTHER -> onSave(row)
                                else -> model.look(row, model.rows.filter { it.kind == Kind.PICTURE || it.kind == Kind.VIDEO })
                            }
                        },
                        onChoose = { model.choose(row) },
                        onSave = { onSave(row) }.takeIf { row.kind != Kind.FOLDER },
                        onRename = { onRename(row) },
                        onDelete = { model.delete(listOf(row)) },
                    )
                    HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
                }
            }
        }
        if (model.searched == null) {
            Button(onClick = onAdd, modifier = Modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 10.dp)) { Text("Add files") }
        }
    }

    if (naming) NameDialog("New folder", "", "Create", onDismiss = { naming = false }) { name, done -> model.newFolder(name, done) }
    model.clash?.let { ClashDialog(it) }
}

@Composable
private fun SearchField(onSearch: (String) -> Unit) {
    var text by remember { mutableStateOf("") }
    OutlinedTextField(
        value = text,
        onValueChange = { text = it },
        label = { Text("Search the whole vault") },
        singleLine = true,
        // What is in the vault is nobody's business, and a keyboard that learns words is somebody.
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { onSearch(text) }),
        modifier = Modifier.fillMaxWidth().padding(start = 16.dp, end = 16.dp, bottom = 10.dp).focusAtOnce(),
    )
}

@Composable
private fun Unreadable(names: List<String>) {
    val title = if (names.size == 1) "1 item could not be read" else "${names.size} items could not be read"
    Row(
        Modifier.padding(start = 16.dp, end = 16.dp, bottom = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(title, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error)
        InfoBubble(
            title = title,
            label = "about what could not be read",
            body = listOf(
                "The names of these files do not decrypt. Most often a sync app made them, as a copy of a file that changed on two devices. Nothing was deleted.",
                names.take(10).joinToString("\n") + if (names.size > 10) "\nand ${names.size - 10} more" else "",
            ),
        )
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun FileRow(
    row: Row, showFolder: Boolean, count: Int?, isChosen: Boolean, onOpen: () -> Unit, onChoose: () -> Unit, onSave: (() -> Unit)?, onRename: () -> Unit, onDelete: () -> Unit,
) {
    var menu by remember { mutableStateOf(false) }
    Row(
        Modifier.fillMaxWidth()
            .combinedClickable(onLongClickLabel = "Choose", onLongClick = onChoose, onClick = onOpen)
            .semantics { selected = isChosen }
            .background(if (isChosen) Gold.veil else Color.Transparent)
            .padding(start = 16.dp, top = 6.dp, bottom = 6.dp, end = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Mark(row.kind)
        Column(Modifier.weight(1f)) {
            Text(row.entry.name, style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
            val detail = if (showFolder) row.folder.ifEmpty { "Vault" } else count?.let(AppModel::files) ?: detailOf(row)
            if (detail.isNotEmpty()) Muted(detail)
        }
        Box {
            TextButton(onClick = { menu = true }, modifier = Modifier.semantics { contentDescription = "More for ${row.entry.name}" }) { Text("⋮", style = MaterialTheme.typography.titleLarge) }
            DropdownMenu(expanded = menu, onDismissRequest = { menu = false }, containerColor = Ink.n750) {
                @Composable
                fun item(text: String, act: () -> Unit) = DropdownMenuItem(text = { Text(text) }, onClick = { menu = false; act() })
                if (onSave != null) item("Save a copy", onSave)
                item("Rename", onRename)
                item("Delete", onDelete)
            }
        }
    }
}

@Composable
fun Mark(kind: Kind) {
    val isFolder = kind == Kind.FOLDER
    Box(
        Modifier.size(40.dp).clip(MaterialTheme.shapes.small).background(if (isFolder) Gold.veil else MaterialTheme.colorScheme.surfaceVariant),
        contentAlignment = Alignment.Center,
    ) {
        val sign = when (kind) {
            Kind.FOLDER -> "▸"
            Kind.PICTURE -> "◩"
            Kind.VIDEO -> "▶"
            Kind.OTHER -> "◆"
        }
        Text(sign, color = if (isFolder) Gold.primary else MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

private val DATE = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)

fun dateOf(millis: Long): String = DATE.format(Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()))

@Composable
private fun detailOf(row: Row): String {
    if (row.entry.isDirectory) return ""
    // Null for a file that is cut off. Opening it says so.
    val size = row.entry.size?.let { Formatter.formatShortFileSize(LocalContext.current, it) } ?: "damaged"
    return listOfNotNull(size, row.entry.modified?.let(::dateOf)).joinToString(", ")
}
