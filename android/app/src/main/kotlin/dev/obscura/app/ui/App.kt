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
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Saving
import dev.obscura.app.Kind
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
    var renamed by remember { mutableStateOf<AppModel.Row?>(null) }

    val viewed = model.viewed
    if (viewed != null && place == Place.OPEN) {
        ViewerScreen(model, viewed, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) })
        return
    }

    Frame(
        model,
        lockState = if (model.work != null) LockState.Working else if (locked) LockState.Locked else LockState.Unlocked,
        section = section.takeIf { place == Place.OPEN },
        onSection = { section = it },
        actions = if (place != Place.OPEN || section != Section.Files || model.chosen.isEmpty()) null else ({
            ChoiceBar(model, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) }, onRename = { renamed = it }, Modifier.navigationBarsPadding())
        }),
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
                        PhotosScreen(model, onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) })
                    } else {
                        FilesScreen(
                            model,
                            onAdd = { model.ask { filePicker.launch(arrayOf("*/*")) } },
                            onSave = { row -> save(Saving.Copy(row), Kind.typeOf(row.entry.name)) },
                            onRename = { renamed = it },
                        )
                    }
                    Section.Trash -> TrashScreen(model)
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

/** What every page shares: the bar with the mark, what happened last, and what is going on. */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun Frame(
    model: AppModel, lockState: LockState, section: Section?, onSection: (Section) -> Unit,
    /** In the place of the sections while something is chosen. */
    actions: (@Composable () -> Unit)?,
    content: @Composable (Modifier) -> Unit,
) {
    Scaffold(
        topBar = {
            TopAppBar(
                title = {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
                        LockMark(state = lockState, size = 24.dp)
                        Text("OBSCURA", style = MaterialTheme.typography.titleMedium, color = Gold.primary)
                    }
                },
                actions = { if (section != null) TextButton(onClick = model.repository::lock) { Text("Lock") } },
                colors = TopAppBarDefaults.topAppBarColors(containerColor = MaterialTheme.colorScheme.background),
            )
        },
        bottomBar = {
            Column {
                WorkBar(model.work, Modifier.then(if (section == null) Modifier.navigationBarsPadding() else Modifier))
                if (actions != null) actions() else if (section != null) Sections(section, onSection)
            }
        },
        containerColor = MaterialTheme.colorScheme.background,
    ) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            NoticeCard(model.notice, model::closeNotice)
            content(Modifier.weight(1f))
        }
    }
}

@Composable
private fun Sections(current: Section, onSection: (Section) -> Unit) {
    NavigationBar(containerColor = MaterialTheme.colorScheme.surface) {
        Section.entries.forEach { item ->
            NavigationBarItem(
                selected = item == current,
                onClick = { onSection(item) },
                // The label next to it says what it is.
                icon = { Icon(item.icon, contentDescription = null) },
                label = { Text(item.label) },
                colors = NavigationBarItemDefaults.colors(
                    selectedIconColor = Gold.bright,
                    selectedTextColor = Gold.bright,
                    unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    indicatorColor = Gold.veil,
                ),
            )
        }
    }
}

/** What happened, and what to do about it. It stays until it is closed: a sentence that matters needs more than four seconds. */
@Composable
fun NoticeCard(notice: AppModel.Notice?, onClose: () -> Unit) {
    AnimatedVisibility(visible = notice != null) {
        // Kept while it fades out.
        val shown = remember { mutableStateOf(notice) }.also { if (notice != null) it.value = notice }.value ?: return@AnimatedVisibility
        Column(
            Modifier
                .padding(horizontal = 16.dp, vertical = 6.dp)
                .fillMaxWidth()
                .background(Ink.n750, MaterialTheme.shapes.small)
                .border(1.dp, if (shown.isBad) ObscuraStatus.bad else Gold.primary.copy(alpha = 0.45f), MaterialTheme.shapes.small)
                .padding(start = 16.dp, top = 12.dp, end = 8.dp, bottom = 2.dp),
        ) {
            Text(shown.text, style = MaterialTheme.typography.bodyMedium, modifier = Modifier.padding(end = 8.dp).semantics { liveRegion = LiveRegionMode.Polite })
            Row(Modifier.align(Alignment.End)) {
                if (shown.action != null) TextButton(onClick = { onClose(); shown.act() }) { Text(shown.action) }
                TextButton(onClick = onClose) { Text("Close") }
            }
        }
    }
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
    Column(modifier.fillMaxWidth().background(Ink.n850)) {
        LinearProgressIndicator(Modifier.fillMaxWidth())
        Row(Modifier.padding(start = 16.dp, end = 8.dp).heightIn(min = 40.dp), verticalAlignment = Alignment.CenterVertically) {
            Text(
                if (work.detail.isEmpty()) work.title else "${work.title}: ${work.detail}",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                maxLines = 1,
                modifier = Modifier.weight(1f),
            )
            if (work.canStop) TextButton(onClick = work::stop) { Text("Stop") }
        }
    }
}
