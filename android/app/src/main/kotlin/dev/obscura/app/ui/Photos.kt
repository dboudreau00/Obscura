package dev.obscura.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Row
import dev.obscura.app.Kind
import java.time.format.DateTimeFormatter
import kotlin.math.roundToInt

/** What a place for a photo shows once that is known: a picture, or a sign when there is none. */
private class Small(val bitmap: Bitmap?)

/**
 * One photo: its picture, and its name over it.
 *
 * It asks for its picture when it comes onto the screen. When it leaves before its turn has come, nothing is made.
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
fun PhotoTile(model: AppModel, row: Row, isChosen: Boolean, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier) {
    var place by remember { mutableStateOf(IntSize.Zero) }
    var small by remember(row.path, row.entry.modified) { mutableStateOf(if (row.kind == Kind.PICTURE) null else Small(null)) }
    LaunchedEffect(row.path, row.entry.modified, place) {
        if (place != IntSize.Zero && row.kind == Kind.PICTURE) small = Small(model.smallPicture(row, place.width, place.height))
    }
    Box(
        modifier
            .clip(MaterialTheme.shapes.small)
            .background(Ink.n800)
            .combinedClickable(onLongClickLabel = "Choose", onLongClick = onLongClick, onClick = onClick)
            .semantics(mergeDescendants = true) { selected = isChosen }
            .onSizeChanged { place = it },
    ) {
        val shown = small
        if (shown?.bitmap != null) {
            Image(shown.bitmap.asImageBitmap(), contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
        } else if (shown != null) {
            Icon(
                if (row.kind == Kind.VIDEO) ObscuraIcons.video else ObscuraIcons.photo, contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant, modifier = Modifier.align(Alignment.Center).size(28.dp),
            )
        }
        Text(
            row.entry.name,
            style = MaterialTheme.typography.bodySmall,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .background(Brush.verticalGradient(0f to Color.Transparent, 0.65f to Color(0xE6050509)))
                .padding(start = 10.dp, top = 28.dp, end = 10.dp, bottom = 8.dp),
        )
        if (isChosen) {
            Icon(
                ObscuraIcons.check, contentDescription = null, tint = MaterialTheme.colorScheme.onPrimary,
                modifier = Modifier.align(Alignment.TopEnd).padding(8.dp).size(26.dp).clip(MaterialTheme.shapes.extraLarge).background(Gold.primary).padding(4.dp),
            )
        }
    }
}

/** In the place of a photo while photos are hidden: as large, and without a word about what is there. */
@Composable
private fun Blank(modifier: Modifier = Modifier) = Box(modifier.clip(MaterialTheme.shapes.small).background(Ink.n750).semantics { contentDescription = "Hidden photo" })

/** What touching a photo does: look at it, or choose it as well once something is chosen. */
private fun AppModel.touched(row: Row, among: List<Row>, onSave: (Row) -> Unit) = when {
    chosen.isNotEmpty() -> choose(row)
    row.kind == Kind.PICTURE || row.kind == Kind.VIDEO -> look(row, among)
    else -> onSave(row)
}

/** The switch for whoever else looks at this screen. */
@Composable
fun HideSwitch(model: AppModel, isHidden: Boolean) {
    TextButton(onClick = { model.hidePhotos(!isHidden) }) { Text(if (isHidden) "Show photos" else "Hide photos", color = MaterialTheme.colorScheme.onSurfaceVariant) }
}

/** The newest photos of the whole vault. Without any there is nothing here, and no hole where it was. */
@Composable
fun LatestPhotos(model: AppModel, onSave: (Row) -> Unit, modifier: Modifier = Modifier) {
    val photos = model.index?.photos.orEmpty()
    if (photos.isEmpty()) return
    val isHidden by model.settings.hidePhotos.collectAsState()
    Column(modifier) {
        Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
            Text("Latest photos", style = MaterialTheme.typography.titleMedium, modifier = Modifier.weight(1f))
            HideSwitch(model, isHidden)
            TextButton(onClick = model::openPhotos) { Text("View all") }
        }
        Film(photos.size) { index ->
            val row = photos[index]
            if (isHidden) Blank() else PhotoTile(model, row, model.chosen.any { it.path == row.path }, { model.touched(row, photos, onSave) }, { model.choose(row) })
        }
    }
}

/**
 * The first photo large and the others beside it, two above each other, as many as fit. When the last one has nothing
 * under it, it is twice as high.
 */
@Composable
private fun Film(count: Int, height: Dp = 224.dp, gap: Dp = 8.dp, photo: @Composable (Int) -> Unit) {
    // How many fit depends on the width, and that is known when they are laid out. No screen has room for more than nine.
    Layout(content = { repeat(minOf(count, 9)) { photo(it) } }, modifier = Modifier.fillMaxWidth()) { photos, constraints ->
        val width = constraints.maxWidth
        val space = gap.roundToPx()
        val columns = minOf((width / 200.dp.toPx()).toInt().coerceIn(1, 4), (count - 1 + 1) / 2)
        val part = (width - space * columns) / (LARGE + columns)
        val large = if (columns == 0) width else (part * LARGE).roundToInt()
        val full = height.roundToPx()
        val half = (full - space) / 2
        val shown = photos.take(1 + 2 * columns)
        val placed = shown.mapIndexed { index, photo ->
            val isAlone = index % 2 == 1 && index == shown.lastIndex
            photo.measure(if (index == 0) Constraints.fixed(large, full) else Constraints.fixed(part.toInt(), if (isAlone) full else half))
        }
        layout(width, full) {
            placed.forEachIndexed { index, photo ->
                if (index == 0) photo.place(0, 0)
                else photo.place(large + space + ((index - 1) / 2 * (part + space)).roundToInt(), if (index % 2 == 1) 0 else half + space)
            }
        }
    }
}

private const val LARGE = 1.6f

private val MONTH = DateTimeFormatter.ofPattern("LLLL yyyy")

/** Every photo and video of the vault, newest first, by month. */
@Composable
fun PhotosScreen(model: AppModel, onSave: (Row) -> Unit, modifier: Modifier = Modifier) {
    val isHidden by model.settings.hidePhotos.collectAsState()
    val index = model.index
    val all = remember(index) { index?.months?.flatMap { it.files }.orEmpty() }
    Column(modifier.fillMaxSize()) {
        Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Text("Photos", style = MaterialTheme.typography.titleMedium, color = Gold.primary, modifier = Modifier.weight(1f))
            HideSwitch(model, isHidden)
            TextButton(onClick = model::goUp) { Text("Back") }
        }
        if (index != null && all.isEmpty()) EmptyState("There are no photos in this vault", "", lockState = LockState.Unlocked)
        LazyVerticalGrid(
            GridCells.Adaptive(108.dp),
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = PaddingValues(start = 16.dp, end = 16.dp, bottom = 16.dp),
        ) {
            for (month in index?.months.orEmpty()) {
                item(key = "month ${month.month}", span = { GridItemSpan(maxLineSpan) }) {
                    Text(month.month?.format(MONTH) ?: "No date", style = MaterialTheme.typography.titleMedium, modifier = Modifier.padding(top = 12.dp))
                }
                items(month.files, key = { it.path }) { row ->
                    val tile = Modifier.aspectRatio(1f)
                    if (isHidden) Blank(tile) else PhotoTile(model, row, model.chosen.any { it.path == row.path }, { model.touched(row, all, onSave) }, { model.choose(row) }, tile)
                }
            }
        }
    }
}

/** What can be done with what is chosen. In the place of the menu, for as long as something is. */
@Composable
fun ChoiceBar(model: AppModel, onSave: (Row) -> Unit, onRename: (Row) -> Unit, modifier: Modifier = Modifier) {
    val chosen = model.chosen
    val one = chosen.singleOrNull()
    Column(modifier.fillMaxWidth().background(MaterialTheme.colorScheme.surface).padding(horizontal = 8.dp)) {
        Row(verticalAlignment = Alignment.CenterVertically) {
            Text(
                one?.entry?.name ?: "${chosen.size} chosen", style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f).padding(start = 8.dp),
            )
            TextButton(onClick = model::goUp) { Text("Done") }
        }
        Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceEvenly) {
            if (one != null && !one.entry.isDirectory) TextButton(onClick = { onSave(one) }) { Text("Save a copy") }
            if (one != null) TextButton(onClick = { onRename(one) }) { Text("Rename") }
            TextButton(onClick = { model.delete(chosen) }) { Text("Delete") }
        }
    }
}
