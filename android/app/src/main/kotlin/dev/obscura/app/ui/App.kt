package dev.obscura.app.ui

import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.IntentSenderRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.RowScope
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.statusBarsPadding
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.grid.LazyGridState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.material3.Icon
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalFocusManager
import androidx.compose.ui.platform.LocalSoftwareKeyboardController
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Saving
import dev.obscura.app.Kind
import dev.obscura.crypto.TrashItem
import dev.obscura.crypto.VaultState
import kotlinx.coroutines.delay

/** The places in the app. Derived from what is the case and never stored, so the two cannot disagree. */
private enum class Place { CHOOSE_HOME, STARTING, GONE, RESTORE, CREATE, UNLOCK, UNUSABLE, PHRASE, OPEN }

enum class Section(val label: String, val icon: ImageVector) {
    Files("Files", ObscuraIcons.files),
    Backup("Backup", ObscuraIcons.backup),
    Trash("Trash", ObscuraIcons.trash),
    Settings("Settings", ObscuraIcons.settings),
}

@Composable
fun ObscuraApp(model: AppModel) {
    val locked by model.repository.locked.collectAsState()
    val phrase by model.repository.phrase.collectAsState()
    val home by model.settings.home.collectAsState()
    val backup by model.backup.state.collectAsState()
    var section by remember { mutableStateOf(Section.Files) }

    val place = when {
        !locked && phrase != null -> Place.PHRASE
        !locked -> Place.OPEN
        home == null || model.isChoosingHome -> Place.CHOOSE_HOME
        model.gone != null -> Place.GONE
        model.isRestoring -> Place.RESTORE
        else -> when (model.found?.state) {
            null -> Place.STARTING
            VaultState.NONE -> Place.CREATE
            VaultState.READY -> Place.UNLOCK
            else -> Place.UNUSABLE
        }
    }

    val savePicker = rememberLauncherForActivityResult(CreateFile(), model::saveTo)
    fun save(what: Saving, type: String) = model.askWhereToSave(what) { savePicker.launch(CreateFile.Wanted(what.name, type)) }

    val homePicker = rememberLauncherForActivityResult(PickFolder(), model::useFolder)
    val movePicker = rememberLauncherForActivityResult(PickFolder(), model::moveToFolder)
    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenMultipleDocuments(), model::addFiles)
    val backupPicker = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument(), model::pickedKeyBackup)

    val driveConsent = rememberLauncherForActivityResult(ActivityResultContracts.StartIntentSenderForResult()) { model.driveAnswered(it.data) }
    LaunchedEffect(model.drivePage, model.work) {
        // Not before the work that asked for it has ended. A dialog is only opened when nothing is running.
        if (model.work == null) model.drivePage?.let { page -> model.showing(page) { driveConsent.launch(IntentSenderRequest.Builder(it).build()) } }
    }

    // The screen going dark locks the vault. So it stays on while words are copied from it, and for as long as someone
    // watches something that needs the vault open.
    KeepScreenOn(place == Place.PHRASE || model.work != null || (section == Section.Backup && place == Place.OPEN && backup.running != null))

    BackHandler(enabled = place == Place.PHRASE) { model.say("Write the words down first. They are shown only now.") }
    BackHandler(enabled = place == Place.CHOOSE_HOME && home != null) { model.chooseHome(false) }
    BackHandler(enabled = place == Place.RESTORE) { model.restoring(false) }
    BackHandler(enabled = place == Place.OPEN && (section != Section.Files || model.canGoUp)) {
        if (section != Section.Files) section = Section.Files else model.goUp()
    }
    // Each of these names a file, so none of them may outlive the open vault.
    var renamed by remember(place) { mutableStateOf<AppModel.Row?>(null) }

    // The box with the password is gone, and the next one on the page would take the keyboard over from it.
    val focus = LocalFocusManager.current
    val keyboard = LocalSoftwareKeyboardController.current
    LaunchedEffect(place) {
        focus.clearFocus(force = true)
        keyboard?.hide()
    }

    // In the trash there is nothing to open, so a tap chooses. What is not there any more is not chosen either.
    var thrown by remember(place) { mutableStateOf(emptyList<TrashItem>()) }
    var purged by remember(place) { mutableStateOf<List<TrashItem>?>(null) }
    LaunchedEffect(model.trash, section) { thrown = if (section == Section.Trash) thrown.filter { item -> model.trash?.any { it.id == item.id } == true } else emptyList() }
    BackHandler(enabled = thrown.isNotEmpty()) { thrown = emptyList() }

    // Out here, so that closing a photo leads back to where it was opened.
    val files = remember(place, model.path, model.searched) { LazyListState() }
    val photos = remember(place, model.isInPhotos) { LazyGridState() }

    val viewed = model.viewed
    if (viewed != null && place == Place.OPEN) {
        ViewerScreen(model, viewed, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) })
        return
    }

    Frame(
        model,
        // Before the vault is open the page itself has the lock, large.
        header = if (place != Place.OPEN && place != Place.PHRASE) null else ({
            Header(nameOf(home).takeIf { place == Place.OPEN }, if (model.work != null) LockState.Working else LockState.Unlocked, model.repository::lock)
        }),
        section = section.takeIf { place == Place.OPEN },
        onSection = { section = it },
        actions = when {
            place != Place.OPEN -> null
            section == Section.Files && model.chosen.isNotEmpty() -> ({
                ChoiceBar(model, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) }, onRename = { renamed = it })
            })
            section == Section.Trash && thrown.isNotEmpty() -> ({
                TrashBar(thrown, onRestore = { model.restore(thrown) }, onPurge = { purged = thrown }, onClose = { thrown = emptyList() })
            })
            else -> null
        },
    ) { modifier ->
        AnimatedContent(
            targetState = Triple(place, section, model.isInPhotos),
            transitionSpec = { fadeIn(tween(240, delayMillis = 60)) togetherWith fadeOut(tween(160)) },
            contentKey = { (place, section, isInPhotos) -> if (place == Place.OPEN) section to (isInPhotos && section == Section.Files) else place },
            label = "place",
            modifier = modifier,
        ) { (shown, tab, isInPhotos) ->
            when (shown) {
                Place.CHOOSE_HOME -> StorageSetupScreen(
                    onUsePhone = model::keepOnPhone,
                    onPickFolder = { model.ask { homePicker.launch(null) } },
                    onConnectDrive = model::connectDrive.takeIf { model.canUseDrive },
                )
                Place.GONE -> GoneScreen(model, onPickFolder = { model.ask { homePicker.launch(null) } })
                Place.STARTING -> SplashScreen()
                Place.CREATE -> CreateScreen(model)
                Place.UNLOCK -> UnlockScreen(model)
                Place.RESTORE -> RestoreScreen(model, onPick = { model.ask { backupPicker.launch(arrayOf("*/*")) } })
                Place.UNUSABLE -> UnusableScreen(model)
                // The last frame of a page on its way out is drawn after the words are gone.
                Place.PHRASE -> phrase?.let {
                    RecoveryPhraseScreen(
                        it,
                        onNotify = { text -> model.say(text) },
                        onDone = model::phraseWrittenDown,
                        onKeepOld = model.repository::dropPhrase.takeIf { _ -> it.replaces },
                    )
                }
                Place.OPEN -> when (tab) {
                    Section.Files -> if (isInPhotos) {
                        PhotosScreen(model, photos, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) })
                    } else {
                        FilesScreen(
                            model, files,
                            onAdd = { model.ask { filePicker.launch(arrayOf("*/*")) } },
                            onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) },
                            onRename = { renamed = it },
                        )
                    }
                    Section.Trash -> TrashScreen(
                        model, thrown, onPurge = { purged = it },
                        onChoose = { item -> thrown = if (thrown.any { it.id == item.id }) thrown.filter { it.id != item.id } else thrown + item },
                    )
                    Section.Backup -> BackupScreen(model, backup)
                    Section.Settings -> SettingsScreen(
                        model,
                        onExport = { save(model.newExport(), "application/zip") },
                        onKeyBackup = { seal -> save(Saving.KeyBackup(seal), "application/json") },
                        onMove = { model.ask { movePicker.launch(null) } },
                    )
                }
            }
        }
    }

    purged?.let { items -> PurgeDialog(items, { purged = null }) { model.purge(items) } }
    renamed?.let { row ->
        NameDialog("Rename", row.entry.name, "Rename", isFile = !row.entry.isDirectory, onDismiss = { renamed = null }) { name, done -> model.rename(row, name, done) }
    }
}

@Composable
fun KeepScreenOn(on: Boolean) {
    val view = LocalView.current
    DisposableEffect(on) {
        view.keepScreenOn = on
        onDispose { view.keepScreenOn = false }
    }
}

/** What every page shares: the ground, the lock over the open vault, what happened last, and what is going on. */
@Composable
private fun Frame(
    model: AppModel, header: (@Composable () -> Unit)?, section: Section?, onSection: (Section) -> Unit,
    /** In the place of the sections while something is chosen. */
    actions: (@Composable () -> Unit)?,
    content: @Composable (Modifier) -> Unit,
) {
    val isTyping = WindowInsets.ime.getBottom(LocalDensity.current) > 0
    Scaffold(
        topBar = { header?.invoke() },
        bottomBar = {
            Column(Modifier.imePadding()) {
                // Over the menu and under the page, so that it never lies on something that could be touched.
                val isLast = section == null || isTyping
                NoticeCard(model.notice, model::closeNotice, Modifier.then(if (isLast && model.work == null) Modifier.navigationBarsPadding() else Modifier))
                WorkBar(model.work, Modifier.then(if (isLast) Modifier.navigationBarsPadding() else Modifier))
                if (actions != null) actions() else if (section != null && !isTyping) Sections(section, onSection)
            }
        },
        containerColor = Color.Transparent,
        contentColor = Words.main,
        modifier = Modifier.background(Ink.n950).ground(isClosed = header == null),
    ) { padding -> content(Modifier.padding(padding).consumeWindowInsets(padding).fillMaxSize()) }
}

/** The lock, the name of the vault, and the way out. Without a [name] it is the page with the phrase, which nobody should leave yet. */
@Composable
private fun Header(name: String?, state: LockState, onLock: () -> Unit) = Row(
    Modifier.statusBarsPadding().fillMaxWidth().heightIn(min = 60.dp).padding(start = 16.dp, end = 14.dp), verticalAlignment = Alignment.CenterVertically,
) {
    LockMark(state = state, size = 44.dp, modifier = Modifier.padding(end = 12.dp))
    if (name == null) {
        Wordmark(18.dp)
    } else {
        Text(
            name, style = MaterialTheme.typography.headlineSmall, maxLines = 1, overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f).semantics { heading() },
        )
        Link("Lock", onLock)
    }
}

/** One entry of the bar at the bottom. */
@Composable
fun RowScope.BarItem(icon: ImageVector, label: String, color: Color, modifier: Modifier = Modifier, isCurrent: Boolean = false) = Column(
    modifier.weight(1f).heightIn(min = 64.dp).padding(horizontal = 2.dp, vertical = 8.dp),
    horizontalAlignment = Alignment.CenterHorizontally, verticalArrangement = Arrangement.spacedBy(5.dp, Alignment.CenterVertically),
) {
    // The label under it says what it is. There are up to four side by side, so its letters grow only as far as all of
    // them have room on a narrow phone.
    Icon(icon, contentDescription = null, tint = color, modifier = Modifier.size(22.dp))
    val density = LocalDensity.current
    Text(
        label, style = MaterialTheme.typography.labelMedium, color = color, textAlign = TextAlign.Center,
        fontSize = with(density) { minOf(13.sp.toPx(), 17.dp.toPx()).toSp() }, lineHeight = with(density) { minOf(17.sp.toPx(), 22.dp.toPx()).toSp() },
        fontWeight = if (isCurrent) FontWeight.Bold else FontWeight.Medium,
        // Not by its color alone.
        modifier = Modifier.drawBehind { if (isCurrent) drawRect(color, Offset(0f, size.height + 2.dp.toPx()), Size(size.width, 1.5.dp.toPx())) },
    )
}

/** What the bar at the bottom lies on. */
fun Modifier.bar(): Modifier = background(Brush.verticalGradient(listOf(Color(0xFF181820), Ink.n850))).drawBehind { drawRect(Ink.line, size = Size(size.width, 1.dp.toPx())) }

@Composable
private fun Sections(current: Section, onSection: (Section) -> Unit) = Row(Modifier.fillMaxWidth().bar().navigationBarsPadding().padding(horizontal = 8.dp).selectableGroup()) {
    Section.entries.forEach { item ->
        BarItem(
            item.icon, item.label, if (item == current) Gold.bright else Words.quiet, isCurrent = item == current,
            modifier = Modifier.clip(MaterialTheme.shapes.extraSmall).selectable(item == current, role = Role.Tab) { onSection(item) },
        )
    }
}

/** What happened, and what to do about it. It stays until it is closed: a sentence that matters needs more than four seconds. */
@Composable
fun NoticeCard(notice: AppModel.Notice?, onClose: () -> Unit, modifier: Modifier = Modifier) {
    AnimatedVisibility(visible = notice != null) {
        // Kept while it fades out.
        val shown = remember { mutableStateOf(notice) }.also { if (notice != null) it.value = notice }.value ?: return@AnimatedVisibility
        val shape = MaterialTheme.shapes.extraSmall
        val color = if (shown.isBad) Words.danger else Gold.primary
        Row(
            modifier
                .padding(horizontal = 14.dp, vertical = 8.dp)
                .fillMaxWidth()
                .shadow(12.dp, shape, ambientColor = color, spotColor = color)
                .background(Color(0xFF25232A), shape)
                .border(1.dp, color.copy(alpha = 0.74f), shape)
                .padding(start = 16.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (shown.isBad) Icon(ObscuraIcons.warning, contentDescription = null, tint = color, modifier = Modifier.padding(end = 12.dp).size(20.dp))
            Text(
                shown.text, style = MaterialTheme.typography.bodyMedium, fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f).padding(vertical = 12.dp).semantics { liveRegion = LiveRegionMode.Polite },
            )
            if (shown.action != null) Link(shown.action, { onClose(); shown.act() }, padding = 10.dp)
            IconAction(ObscuraIcons.close, "Close", onClose, tint = Gold.bright)
        }
    }
}

/** A gold line in a dark one. Without [share] it only says that something is going on. */
@Composable
fun Progress(share: Float?) {
    val modifier = Modifier.fillMaxWidth().height(6.dp).clip(CircleShape)
    if (share == null) LinearProgressIndicator(modifier, color = Gold.primary, trackColor = Ink.edge)
    else LinearProgressIndicator({ share }, modifier, color = Gold.primary, trackColor = Ink.edge, drawStopIndicator = {})
}

@Composable
fun WorkBar(work: AppModel.Work?, modifier: Modifier) {
    // Most things are over before anyone could read what they were called.
    var takesLong by remember(work) { mutableStateOf(false) }
    LaunchedEffect(work) {
        delay(300)
        takesLong = true
    }
    if (work == null || !takesLong) return
    Column(modifier.padding(horizontal = 14.dp, vertical = 8.dp).fillMaxWidth().panel(MaterialTheme.shapes.medium).padding(start = 18.dp, top = 4.dp, end = 10.dp, bottom = 16.dp)) {
        Row(Modifier.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (work.detail.isEmpty()) work.title else "${work.title}: ${work.detail}",
                style = MaterialTheme.typography.titleMedium, maxLines = 2, overflow = TextOverflow.Ellipsis, modifier = Modifier.weight(1f),
            )
            if (work.canStop) Link("Stop", work::stop)
        }
        Box(Modifier.padding(end = 8.dp)) { Progress(null) }
    }
}
