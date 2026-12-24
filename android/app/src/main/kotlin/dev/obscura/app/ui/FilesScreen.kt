package dev.obscura.app.ui

import android.text.format.Formatter
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.DropdownMenu
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.MenuDefaults
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalFocusManager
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
fun FilesScreen(model: AppModel, state: LazyListState, onAdd: () -> Unit, onSave: (Row) -> Unit, onRename: (Row) -> Unit, modifier: Modifier = Modifier) {
    var naming by remember { mutableStateOf(false) }
    val searched = model.searched
    val isTop = model.path.isEmpty() && searched == null

    PullToRefreshBox(isRefreshing = false, onRefresh = model::refresh, modifier = modifier) {
        LazyColumn(Modifier.fillMaxSize(), state, contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 20.dp)) {
            if (!isTop) {
                item(key = "title") { PageTitle(if (searched != null) "\"$searched\"" else model.path.substringAfterLast('/'), onBack = model::goUp) }
            }
            item(key = "tools") {
                Row(Modifier.fillMaxWidth().padding(top = if (isTop) 10.dp else 0.dp, bottom = 8.dp), horizontalArrangement = Arrangement.spacedBy(12.dp), verticalAlignment = Alignment.CenterVertically) {
                    SearchField(searched.orEmpty(), model::search, Modifier.weight(1f))
                    // What was found lies in many folders, so there is none to add something to.
                    if (searched == null) AddButton(onAdd, onNewFolder = { naming = true })
                }
            }
            if (model.unreadable.isNotEmpty()) item(key = "unreadable") { Unreadable(model.unreadable) }
            if (isTop) item(key = "latest photos") { LatestPhotos(model, onSave) }
            if (model.rows.isEmpty()) item(key = "empty") { EmptyState(if (searched != null) "Nothing with that name" else "Nothing here yet", Modifier.padding(top = 8.dp)) }

            fun part(title: String?, rows: List<Row>) {
                if (rows.isEmpty()) return
                if (title != null) item(key = "title $title") { SectionTitle(title, Modifier.padding(top = 14.dp, bottom = 4.dp)) }
                items(rows, key = { it.path }) { row ->
                    FileRow(
                        row,
                        showFolder = searched != null,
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
                    HorizontalDivider(color = Ink.line)
                }
            }
            if (searched != null) {
                part(null, model.rows)
            } else {
                part("Folders", model.rows.filter { it.entry.isDirectory })
                part("Files", model.rows.filter { !it.entry.isDirectory })
            }
        }
    }

    if (naming) NameDialog("New folder", "", "Create", onDismiss = { naming = false }) { name, done -> model.newFolder(name, done) }
    model.clash?.let { ClashDialog(it) }
}

@Composable
private fun AddButton(onAdd: () -> Unit, onNewFolder: () -> Unit) {
    var isOpen by remember { mutableStateOf(false) }
    Box {
        GoldButton("Add", { isOpen = true }, icon = ObscuraIcons.add)
        ObscuraMenu(isOpen, { isOpen = false }, listOf(MenuEntry("Add files", ObscuraIcons.document, onAdd), MenuEntry("New folder", ObscuraIcons.folder, onNewFolder)))
    }
}

class MenuEntry(val text: String, val icon: ImageVector, val act: () -> Unit, val isDanger: Boolean = false)

@Composable
fun ObscuraMenu(isOpen: Boolean, onClose: () -> Unit, entries: List<MenuEntry>) {
    DropdownMenu(expanded = isOpen, onDismissRequest = onClose, containerColor = Ink.n750, shape = MaterialTheme.shapes.small, border = BorderStroke(1.dp, Ink.edge)) {
        for (entry in entries) {
            val color = if (entry.isDanger) Words.danger else Words.main
            DropdownMenuItem(
                text = { Text(entry.text, style = MaterialTheme.typography.bodyLarge) },
                leadingIcon = { Icon(entry.icon, contentDescription = null, modifier = Modifier.size(20.dp)) },
                colors = MenuDefaults.itemColors(textColor = color, leadingIconColor = color),
                onClick = { onClose(); entry.act() },
            )
        }
    }
}

/** The three dots at the end of a line. */
@Composable
fun MoreButton(name: String, entries: List<MenuEntry>) {
    var isOpen by remember { mutableStateOf(false) }
    Box {
        // The dots end where the line ends. What can be touched around them reaches into the margin.
        IconAction(ObscuraIcons.more, "More for $name", { isOpen = true }, Modifier.offset(x = 11.dp), tint = Words.quiet)
        ObscuraMenu(isOpen, { isOpen = false }, entries)
    }
}

@Composable
private fun SearchField(searched: String, onSearch: (String) -> Unit, modifier: Modifier) {
    var text by remember(searched) { mutableStateOf(searched) }
    val focus = LocalFocusManager.current
    OutlinedTextField(
        value = text,
        onValueChange = { text = it },
        placeholder = { Text("Search the whole vault", maxLines = 1, overflow = TextOverflow.Ellipsis) },
        leadingIcon = { Icon(ObscuraIcons.search, contentDescription = null, tint = Words.quiet, modifier = Modifier.size(20.dp)) },
        singleLine = true,
        // What is in the vault is nobody's business, and a keyboard that learns words is somebody.
        keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Search),
        keyboardActions = KeyboardActions(onSearch = { focus.clearFocus(); onSearch(text) }),
        shape = MaterialTheme.shapes.extraSmall,
        colors = fieldColors(),
        modifier = modifier.heightIn(min = 50.dp),
    )
}

@Composable
private fun Unreadable(names: List<String>) {
    val title = if (names.size == 1) "1 item could not be read" else "${names.size} items could not be read"
    Row(verticalAlignment = Alignment.CenterVertically) {
        Text(title, style = MaterialTheme.typography.bodyMedium, color = Words.danger)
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

/** A line of a list: what kind of thing it is, its name with something under it or without, and what is at its end. */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun Line(icon: ImageVector, isFolder: Boolean, name: String, under: String?, isChosen: Boolean, onOpen: () -> Unit, onChoose: () -> Unit, end: @Composable RowScope.() -> Unit) = Row(
    Modifier
        .fillMaxWidth()
        .combinedClickable(onLongClickLabel = "Choose", onLongClick = onChoose, onClick = onOpen)
        .semantics { selected = isChosen }
        .background(if (isChosen) Gold.veil else Color.Transparent)
        .heightIn(min = 54.dp),
    verticalAlignment = Alignment.CenterVertically,
) {
    Box(Modifier.width(34.dp), contentAlignment = Alignment.CenterStart) {
        if (isChosen) Chosen() else Icon(icon, contentDescription = null, tint = Gold.bright, modifier = Modifier.size(22.dp).drawBehind { if (isFolder) folder() })
    }
    Column(Modifier.weight(1f).padding(vertical = 8.dp)) {
        Text(name, style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis)
        if (under != null) Muted(under)
    }
    end()
}

/** A folder is filled a little, which tells it from a file at the size it has here. */
private fun DrawScope.folder() {
    val unit = size.width / 24
    drawRoundRect(Color(0x30E3B23C), Offset(2 * unit, 5 * unit), Size(20 * unit, 15 * unit), CornerRadius(2 * unit))
}

@Composable
private fun FileRow(
    row: Row, showFolder: Boolean, count: Int?, isChosen: Boolean, onOpen: () -> Unit, onChoose: () -> Unit, onSave: (() -> Unit)?, onRename: () -> Unit, onDelete: () -> Unit,
) = Line(iconOf(row.kind), row.kind == Kind.FOLDER, row.entry.name, if (showFolder) row.folder.ifEmpty { "Vault" } else null, isChosen, onOpen, onChoose) {
    Muted(count?.let(AppModel::files) ?: if (row.kind == Kind.FOLDER) "" else sizeOf(row), Modifier.padding(start = 10.dp))
    MoreButton(
        row.entry.name,
        listOfNotNull(
            onSave?.let { MenuEntry("Save a copy", ObscuraIcons.out, it) }, MenuEntry("Rename", ObscuraIcons.edit, onRename), MenuEntry("Delete", ObscuraIcons.trash, onDelete, isDanger = true),
        ),
    )
}

fun iconOf(kind: Kind): ImageVector = when (kind) {
    Kind.FOLDER -> ObscuraIcons.folder
    Kind.PICTURE -> ObscuraIcons.photo
    Kind.VIDEO -> ObscuraIcons.video
    Kind.OTHER -> ObscuraIcons.document
}

private val DATE = DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM)

fun dateOf(millis: Long): String = DATE.format(Instant.ofEpochMilli(millis).atZone(ZoneId.systemDefault()))

/** Null for a file that is cut off. Opening it says so. */
@Composable
private fun sizeOf(row: Row): String = row.entry.size?.let { Formatter.formatShortFileSize(LocalContext.current, it) } ?: "damaged"

/** What there is no room for in the list: how large a file is and when it was stored. */
@Composable
fun detailOf(row: Row): String =
    if (row.entry.isDirectory) "" else listOfNotNull(sizeOf(row), row.entry.modified?.let(::dateOf)).joinToString(", ")
