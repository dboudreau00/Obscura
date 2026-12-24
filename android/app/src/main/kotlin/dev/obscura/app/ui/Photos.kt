package dev.obscura.app.ui

import android.graphics.Bitmap
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.offset
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.grid.GridCells
import androidx.compose.foundation.lazy.grid.GridItemSpan
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.lazy.grid.LazyVerticalGrid
import androidx.compose.foundation.lazy.grid.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.Layout
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.selected
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Constraints
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
fun PhotoTile(
    model: AppModel, row: Row, isChosen: Boolean, onClick: () -> Unit, onLongClick: () -> Unit, modifier: Modifier = Modifier,
    /** The size of the name. Three of them share a line on the page of photos. */
    name: TextUnit = 15.sp,
) {
    var place by remember { mutableStateOf(IntSize.Zero) }
    var small by remember(row.path, row.entry.modified) { mutableStateOf(if (row.kind == Kind.PICTURE) null else Small(null)) }
    LaunchedEffect(row.path, row.entry.modified, place) {
        if (place != IntSize.Zero && row.kind == Kind.PICTURE) small = Small(model.smallPicture(row, place.width, place.height))
    }
    Box(
        modifier
            .clip(MaterialTheme.shapes.small)
            .background(Ink.n800)
            .then(if (isChosen) Modifier.border(2.dp, Gold.bright, MaterialTheme.shapes.small) else Modifier)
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
                tint = Words.quiet, modifier = Modifier.align(Alignment.Center).size(28.dp),
            )
        }
        Text(
            row.entry.name,
            style = MaterialTheme.typography.titleMedium, fontSize = name,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier
                .align(Alignment.BottomStart)
                .fillMaxWidth()
                .background(Brush.verticalGradient(0f to Color.Transparent, 0.65f to Color(0xE6050509)))
                .padding(start = 9.dp, top = 28.dp, end = 7.dp, bottom = 7.dp),
        )
        if (isChosen) Chosen(Modifier.align(Alignment.TopEnd).padding(8.dp))
    }
}

/** The mark on what is chosen: gold with a check. */
@Composable
fun Chosen(modifier: Modifier = Modifier) = Icon(
    ObscuraIcons.check, contentDescription = null, tint = Gold.ink,
    modifier = modifier.size(24.dp).background(Brush.verticalGradient(listOf(Gold.bright, Gold.primary, Gold.deep)), CircleShape).padding(5.dp),
)

/** In the place of a photo while photos are hidden: as large, and without a word about what is there. */
@Composable
private fun Blank(modifier: Modifier = Modifier) = MaterialTheme.shapes.small.let { shape ->
    Box(
        modifier.background(Brush.linearGradient(listOf(Color(0xFF1D1D28), Ink.n850)), shape).border(1.dp, Color(0xFF30303B), shape)
            .semantics { contentDescription = "Hidden photo" },
    )
}

/** What touching a photo does: look at it, or choose it as well once something is chosen. */
private fun AppModel.touched(row: Row, among: List<Row>, onSave: (Row) -> Unit) = when {
    chosen.isNotEmpty() -> choose(row)
    row.kind == Kind.PICTURE || row.kind == Kind.VIDEO -> look(row, among)
    else -> onSave(row)
}

/** The switch for whoever else looks at this screen. */
@Composable
fun HideSwitch(model: AppModel, isHidden: Boolean) {
    Link(if (isHidden) "Show photos" else "Hide photos", { model.hidePhotos(!isHidden) }, color = Words.quiet)
}

/** The newest photos of the whole vault. Without any there is nothing here, and no hole where it was. */
@Composable
fun LatestPhotos(model: AppModel, onSave: (Row) -> Unit, modifier: Modifier = Modifier) {
    val photos = model.index?.photos.orEmpty()
    if (photos.isEmpty()) return
    val isHidden by model.settings.hidePhotos.collectAsState()
    Column(modifier) {
        // On two lines when large letters need the room.
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.SpaceBetween, itemVerticalAlignment = Alignment.CenterVertically) {
            Text("Latest photos", style = MaterialTheme.typography.titleLarge, modifier = Modifier.semantics { heading() })
            Row(Modifier.offset(x = 6.dp)) {
                HideSwitch(model, isHidden)
                Link("View all", model::openPhotos)
            }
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
fun PhotosScreen(model: AppModel, state: LazyGridState, onSave: (Row) -> Unit, modifier: Modifier = Modifier) {
    val isHidden by model.settings.hidePhotos.collectAsState()
    val index = model.index
    val all = remember(index) { index?.months?.flatMap { it.files }.orEmpty() }
    Column(modifier.fillMaxSize()) {
        PageTitle("Photos", Modifier.padding(horizontal = 20.dp), onBack = model::goUp) { HideSwitch(model, isHidden) }
        if (index != null && all.isEmpty()) EmptyState("There are no photos in this vault", Modifier.padding(20.dp))
        LazyVerticalGrid(
            GridCells.Adaptive(108.dp), state = state,
            horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp),
            contentPadding = PaddingValues(start = 20.dp, end = 20.dp, bottom = 20.dp),
        ) {
            for (month in index?.months.orEmpty()) {
                item(key = "month ${month.month}", span = { GridItemSpan(maxLineSpan) }) {
                    SectionTitle(month.month?.format(MONTH) ?: "No date", Modifier.padding(top = 12.dp, bottom = 2.dp))
                }
                items(month.files, key = { it.path }) { row ->
                    val tile = Modifier.aspectRatio(1f)
                    if (isHidden) Blank(tile) else PhotoTile(model, row, model.chosen.any { it.path == row.path }, { model.touched(row, all, onSave) }, { model.choose(row) }, tile, name = 13.sp)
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
    Column(modifier.fillMaxWidth().bar()) {
        Row(Modifier.padding(start = 20.dp, top = 6.dp, end = 8.dp), verticalAlignment = Alignment.CenterVertically) {
            Column(Modifier.weight(1f)) {
                Text(one?.entry?.name ?: "${chosen.size} chosen", style = MaterialTheme.typography.titleMedium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                val detail = one?.let { detailOf(it) }.orEmpty()
                if (detail.isNotEmpty()) Muted(detail)
            }
            IconAction(ObscuraIcons.close, "Choose nothing", model::goUp)
        }
        Row(Modifier.fillMaxWidth().navigationBarsPadding().padding(horizontal = 8.dp)) {
            @Composable
            fun act(icon: ImageVector, label: String, color: Color = Words.main, act: () -> Unit) =
                BarItem(icon, label, color, Modifier.clip(MaterialTheme.shapes.extraSmall).clickable(role = Role.Button, onClick = act))
            if (one != null && !one.entry.isDirectory) act(ObscuraIcons.out, "Save a copy") { onSave(one) }
            if (one != null) act(ObscuraIcons.edit, "Rename") { onRename(one) }
            act(ObscuraIcons.trash, "Delete", Words.danger) { model.delete(chosen) }
        }
    }
}
