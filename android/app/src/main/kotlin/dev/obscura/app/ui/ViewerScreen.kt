package dev.obscura.app.ui

import android.graphics.Bitmap
import android.view.SurfaceView
import androidx.activity.compose.BackHandler
import androidx.compose.foundation.Image
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.rememberTransformableState
import androidx.compose.foundation.gestures.transformable
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.pager.HorizontalPager
import androidx.compose.foundation.pager.rememberPagerState
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableFloatStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.layout.onSizeChanged
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.Lifecycle
import androidx.lifecycle.compose.LifecycleEventEffect
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.ui.PlayerView
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Row
import dev.obscura.app.Kind
import dev.obscura.app.explain
import dev.obscura.app.media.EncryptedDataSource
import dev.obscura.app.media.Pictures
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.awaitCancellation

/** One picture or video over the whole screen, with the others of the list to the left and right. */
@Composable
fun ViewerScreen(model: AppModel, first: Row, onSave: (Row) -> Unit) {
    val rows = remember(model.rows) { model.rows.filter { it.kind == Kind.PICTURE || it.kind == Kind.VIDEO } }
    val pager = rememberPagerState(initialPage = rows.indexOfFirst { it.path == first.path }.coerceAtLeast(0)) { rows.size }
    val current = rows.getOrNull(pager.currentPage) ?: return
    BackHandler { model.viewed = null }

    Surface(color = Color.Black, contentColor = MaterialTheme.colorScheme.onSurface) {
        Column(Modifier.fillMaxSize().statusBarsPadding().navigationBarsPadding()) {
            ViewerBar(current.entry.name, onSave = { onSave(current) }, onClose = { model.viewed = null })
            NoticeCard(model.notice, model::closeNotice)
            WorkBar(model.work, Modifier)
            HorizontalPager(pager, Modifier.weight(1f), key = { rows[it].path }) { page ->
                val row = rows[page]
                if (row.kind == Kind.PICTURE) Picture(model, row) else Video(model, row, isShown = pager.settledPage == page)
            }
        }
    }
}

@Composable
private fun ViewerBar(name: String, onSave: () -> Unit, onClose: () -> Unit) {
    Row(Modifier.fillMaxWidth().padding(start = 16.dp, end = 4.dp), verticalAlignment = Alignment.CenterVertically) {
        Text(name, style = MaterialTheme.typography.bodyMedium, maxLines = 1, overflow = TextOverflow.MiddleEllipsis, modifier = Modifier.weight(1f))
        TextButton(onClick = onSave) { Text("Save a copy") }
        TextButton(onClick = onClose) { Text("Close") }
    }
}

@Composable
private fun Picture(model: AppModel, row: Row) {
    var bitmap by remember(row.path) { mutableStateOf<Bitmap?>(null) }
    var problem by remember(row.path) { mutableStateOf<String?>(null) }
    LaunchedEffect(row.path) {
        try {
            bitmap = model.repository.use { Pictures.load(it, row.path) }
        } catch (error: CancellationException) {
            throw error
        } catch (error: Exception) {
            problem = explain(error)
        }
    }
    val shown = bitmap
    when {
        problem != null -> Message(problem!!)
        shown == null -> Box(Modifier.fillMaxSize(), contentAlignment = Alignment.Center) { CircularProgressIndicator() }
        else -> Zoomable { modifier -> Image(shown.asImageBitmap(), contentDescription = row.entry.name, contentScale = ContentScale.Fit, modifier = modifier) }
    }
}

@Composable
private fun Message(text: String) = Box(Modifier.fillMaxSize().padding(32.dp), contentAlignment = Alignment.Center) {
    Text(text, style = MaterialTheme.typography.bodyLarge, textAlign = TextAlign.Center)
}

/** Two fingers or two taps enlarge it. At its normal size a finger belongs to the pages. */
@Composable
private fun Zoomable(content: @Composable (Modifier) -> Unit) {
    var scale by remember { mutableFloatStateOf(1f) }
    var offset by remember { mutableStateOf(Offset.Zero) }
    var size by remember { mutableStateOf(IntSize.Zero) }

    /** Enlarge by [zoom] so that what is under [finger] stays there, and never push the picture off the screen. */
    fun change(finger: Offset, zoom: Float, pan: Offset = Offset.Zero) {
        val next = (scale * zoom).coerceIn(1f, 8f)
        val from = finger - Offset(size.width / 2f, size.height / 2f)
        val moved = from - (from - offset) * (next / scale) + pan
        val room = Offset(size.width * (next - 1) / 2, size.height * (next - 1) / 2)
        scale = next
        offset = Offset(moved.x.coerceIn(-room.x, room.x), moved.y.coerceIn(-room.y, room.y))
    }
    val state = rememberTransformableState { finger, zoom, pan, _ -> change(finger, zoom, pan) }
    content(
        Modifier
            .fillMaxSize()
            .onSizeChanged { size = it }
            .pointerInput(Unit) { detectTapGestures(onDoubleTap = { change(it, if (scale > 1f) 1 / scale else 3f) }) }
            .transformable(state, canPan = { scale > 1f })
            .graphicsLayer(scaleX = scale, scaleY = scale, translationX = offset.x, translationY = offset.y),
    )
}

@androidx.annotation.OptIn(androidx.media3.common.util.UnstableApi::class)
@Composable
private fun Video(model: AppModel, row: Row, isShown: Boolean) {
    val context = LocalContext.current
    var problem by remember(row.path) { mutableStateOf<String?>(null) }
    var isPlaying by remember(row.path) { mutableStateOf(false) }
    // A player holds a decoder, and a phone has few of them. The pages to the left and right get none.
    if (!isShown) return
    if (problem != null) return Message(problem!!)

    val player = remember(row.path) {
        ExoPlayer.Builder(context)
            .setMediaSourceFactory(DefaultMediaSourceFactory(EncryptedDataSource.Factory(model.repository::current)))
            .build()
            .apply {
                addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(playing: Boolean) {
                        isPlaying = playing
                    }

                    override fun onPlayerError(error: PlaybackException) {
                        problem = generateSequence<Throwable>(error) { it.cause }.firstOrNull { it is dev.obscura.crypto.ObscuraException }?.let(::explain)
                            ?: "This video cannot be played here. Save a copy to open it in another app."
                    }
                })
                setMediaItem(MediaItem.fromUri(EncryptedDataSource.uriFor(row.path)))
                prepare()
                playWhenReady = true
            }
    }
    DisposableEffect(player) { onDispose { player.release() } }
    LifecycleEventEffect(Lifecycle.Event.ON_STOP) { player.pause() }
    if (isPlaying) {
        KeepScreenOn(true)
        // Someone who watches does not touch the screen.
        LaunchedEffect(Unit) { model.repository.holdingIdleLock { awaitCancellation() } }
    }
    AndroidView(
        factory = { PlayerView(it).apply { (videoSurfaceView as? SurfaceView)?.setSecure(true); setShowNextButton(false); setShowPreviousButton(false) } },
        update = { it.player = player },
        onRelease = { it.player = null },
        modifier = Modifier.fillMaxSize(),
    )
}

