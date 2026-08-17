package dev.obscura.app

import android.net.Uri
import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.compose.setContent
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Text
import androidx.compose.material3.TopAppBar
import androidx.compose.material3.TopAppBarDefaults
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.sync.BackupScheduler
import dev.obscura.app.ui.BackupScreen
import dev.obscura.app.ui.FilesScreen
import dev.obscura.app.ui.Gold
import dev.obscura.app.ui.LockGlyph
import dev.obscura.app.ui.LockMark
import dev.obscura.app.ui.LockState
import dev.obscura.app.ui.ObscuraTheme
import dev.obscura.app.ui.RecoveryPhraseScreen
import dev.obscura.app.ui.SettingsScreen
import dev.obscura.app.ui.SplashScreen
import dev.obscura.app.ui.StorageSetupScreen
import dev.obscura.app.ui.UnlockScreen
import dev.obscura.app.ui.message
import dev.obscura.app.vault.BackupStatus
import dev.obscura.app.vault.Connectivity
import dev.obscura.app.vault.VaultRepository
import dev.obscura.crypto.ObscuraVault
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Single-activity Compose shell.
 *
 * Deliberately thin: the interesting logic lives in VaultRepository, CameraRollScanner, and
 * BackupWorker. The UI's security-relevant jobs are FLAG_SECURE, never holding key material, and
 * never leaving a coroutine failure unhandled — an uncaught exception in a `launch` block takes the
 * whole process down, and doing that while a vault is open is both a crash and a bad look.
 */
class MainActivity : ComponentActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Keeps vault contents out of screenshots and the recent-apps thumbnail. Cheap, and its
        // absence quietly undoes an encrypted-storage pitch.
        //
        // Verified on an emulator: with this set, `adb exec-out screencap` returns a black frame.
        // That also means capturing UI screenshots requires temporarily commenting this out — do
        // that in a scratch build, never in a committed one.
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)

        setContent {
            ObscuraTheme {
                ObscuraApp(VaultRepository.get(applicationContext))
            }
        }
    }
}

private enum class Section(val label: String) { Files("Files"), Backup("Backup"), Settings("Settings") }

/**
 * The app's top-level screens.
 *
 * Derived from state rather than stored, so the screen shown can never disagree with the state it
 * is drawn from — and so a single cross-fade can carry the app *between* screens rather than each
 * one appearing abruptly where the last was.
 */
private enum class Screen { Splash, StorageSetup, Unlock, Phrase, Main }

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ObscuraApp(repository: VaultRepository) {
    val context = LocalContext.current
    val scope = rememberCoroutineScope()
    val snackbar = remember { SnackbarHostState() }

    val locked by repository.locked.collectAsState()
    val settings by repository.backupSettings.collectAsState()
    val storageKind by repository.storageKind.collectAsState()
    var restoring by remember { mutableStateOf(true) }

    var section by remember { mutableStateOf(Section.Files) }
    var busy by remember { mutableStateOf(false) }
    var unlockError by remember { mutableStateOf<String?>(null) }
    var canCreate by remember { mutableStateOf(false) }
    var reveal by remember { mutableStateOf<VaultRepository.CreatedVault?>(null) }

    var permission by remember { mutableStateOf(MediaPermissions.level(context)) }
    var notificationsGranted by remember { mutableStateOf(MediaPermissions.notificationsGranted(context)) }

    var path by remember { mutableStateOf("") }
    var entries by remember { mutableStateOf(emptyList<ObscuraVault.Entry>()) }
    var listing by remember { mutableStateOf(false) }
    var listError by remember { mutableStateOf<String?>(null) }

    /**
     * Show a message without blocking the caller.
     *
     * `showSnackbar` suspends until the snackbar is dismissed. Awaiting it inside [guarded] meant
     * `busy` stayed true for the *entire* life of the message — so after picking storage, the unlock
     * button sat disabled and reading "Working…" for several seconds with nothing running. Every
     * message goes through here so that cannot come back.
     */
    fun say(message: String) {
        scope.launch { snackbar.showSnackbar(message) }
    }

    /**
     * Run work that can fail, without ever letting it reach the default handler.
     *
     * Every suspend call in this file goes through here. A bare `scope.launch { … }` around an
     * operation that touches the network will eventually throw, and an uncaught exception in a
     * coroutine crashes the process.
     */
    fun guarded(onError: (String) -> Unit = { say(it) }, block: suspend () -> Unit) {
        scope.launch {
            busy = true
            try {
                block()
            } catch (error: Exception) {
                onError(error.message ?: "Something went wrong.")
            } finally {
                busy = false
            }
        }
    }

    /**
     * Write an export to wherever the user pointed the system file picker.
     *
     * `CreateDocument` rather than a path of our own choosing: the archive holds decrypted files, so
     * the user should be the one deciding where it lands — and on modern Android an app cannot write
     * to shared storage any other way without permissions it has no business holding.
     */
    /**
     * Delete a half-written file.
     *
     * A failed save that leaves a zero-byte document behind is worse than one that leaves nothing:
     * `obscura-key-backup.json` sitting in Downloads looks exactly like a successful backup right up
     * until the day it is needed.
     */
    fun discard(uri: Uri) {
        runCatching { android.provider.DocumentsContract.deleteDocument(context.contentResolver, uri) }
    }

    val exportLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.CreateDocument("application/zip"),
    ) { uri: Uri? ->
        repository.endHandOff()
        if (uri == null) return@rememberLauncherForActivityResult
        guarded(onError = { message -> discard(uri); say(message) }) {
            val stream = context.contentResolver.openOutputStream(uri)
                ?: throw IllegalStateException("could not open that location for writing")
            val summary = repository.exportTo(stream)
            say(
                "Exported ${summary.files} file(s)" +
                    if (summary.failures.isEmpty()) "." else ", ${summary.failures.size} unreadable.",
            )
        }
    }

    // Held between the passphrase prompt and the save dialog. Cleared as soon as the file is written
    // — it is a credential, and a Compose state holding one for longer than the operation is a leak
    // waiting for a screenshot.
    var sealPassphrase by remember { mutableStateOf<String?>(null) }
    var askingForSeal by remember { mutableStateOf(false) }

    val keyBackupLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.CreateDocument("application/json"),
    ) { uri: Uri? ->
        repository.endHandOff()
        val passphrase = sealPassphrase
        sealPassphrase = null
        if (uri == null) return@rememberLauncherForActivityResult
        guarded(onError = { message -> discard(uri); say(message) }) {
            val json = repository.keyBackupJson(passphrase)
            val stream = context.contentResolver.openOutputStream(uri)
                ?: throw IllegalStateException("could not open that location for writing")
            withContext(Dispatchers.IO) { stream.use { it.write(json.toByteArray()) } }
            say(
                if (passphrase.isNullOrEmpty()) {
                    "Unsealed key backup saved. Keep it where you would keep the vault."
                } else {
                    "Sealed key backup saved."
                },
            )
        }
    }


    /** Launch a save dialog with lock-on-background suppressed for its duration. */
    fun saveAs(
        launcher: androidx.activity.result.ActivityResultLauncher<String>,
        suggestedName: String,
    ) {
        repository.beginHandOff()
        launcher.launch(suggestedName)
    }

    suspend fun loadFolder(next: String) {
        listing = true
        listError = null
        try {
            val vault = repository.unlockedVault()
            if (vault == null) {
                // Auto-lock fired between the tap and here. Not an error worth a red banner.
                entries = emptyList()
                return
            }
            entries = withContext(Dispatchers.IO) { vault.list(next) }
            path = next
        } catch (error: Exception) {
            listError = error.message ?: "unreadable"
        } finally {
            listing = false
        }
    }

    // Reconnect to whatever storage was configured last, before deciding which screen to show.
    // Without this the app asks where to keep the vault on every launch.
    LaunchedEffect(Unit) {
        runCatching { repository.restoreConfiguredBackend() }
        // A floor, not a delay for its own sake: reconnecting is fast on device storage, and a
        // splash that flashes for 80 ms reads as a glitch rather than as a start-up.
        delay(900)
        restoring = false
    }

    // Permission state can change while the app is backgrounded — the user may have revoked access
    // in Settings — so it is re-read whenever the vault state changes rather than cached at start.
    LaunchedEffect(locked) {
        permission = MediaPermissions.level(context)
        notificationsGranted = MediaPermissions.notificationsGranted(context)
        if (!locked) loadFolder("")
    }

    // Placed after `saveAs`: a local function has to be declared before it is referenced, and the
    // dialog's confirm handler calls it.
    if (askingForSeal) {
        SealPassphraseDialog(
            onDismiss = { askingForSeal = false },
            onConfirm = { entered ->
                askingForSeal = false
                sealPassphrase = entered.ifEmpty { null }
                saveAs(keyBackupLauncher, "obscura-key-backup.json")
            },
        )
    }

    val screen = when {
        restoring -> Screen.Splash
        storageKind == null -> Screen.StorageSetup
        reveal != null -> Screen.Phrase
        locked -> Screen.Unlock
        else -> Screen.Main
    }

    val lockState = when {
        busy -> LockState.Working
        unlockError != null && locked -> LockState.Denied
        locked -> LockState.Locked
        else -> LockState.Unlocked
    }

    // Back must not walk out of the recovery-phrase screen.
    //
    // Found by pressing it: the phrase screen is the app's root at that moment, so Back finished the
    // activity — and the phrase is shown exactly once and cannot be re-derived. One reflexive swipe
    // and the only spare key to the vault is gone. It is intercepted and turned into a nudge instead.
    androidx.activity.compose.BackHandler(enabled = screen == Screen.Phrase) {
        say("Write the phrase down first — it cannot be shown again.")
    }

    // Elsewhere Back should walk up the app rather than out of it: from Backup or Settings, home to
    // Files. Leaving is then one more press, which is what people expect from a bottom nav.
    androidx.activity.compose.BackHandler(enabled = screen == Screen.Main && section != Section.Files) {
        section = Section.Files
    }

    ObscuraScaffold(
        snackbar = snackbar,
        lockState = lockState,
        // The bars are hidden until there is somewhere to navigate to. Showing an empty nav bar on
        // the setup screen implies three places to go, none of which exist yet.
        showChrome = screen == Screen.Main || screen == Screen.Unlock || screen == Screen.Phrase,
        section = if (screen == Screen.Main) section else null,
        onSection = { section = it },
    ) { padding ->
        AnimatedContent(
            targetState = screen,
            transitionSpec = {
                // The splash leaves by scaling *through* the viewer rather than fading flat, which
                // reads as passing the lock rather than dismissing it. Everything else is a plain
                // cross-fade: these are changes of state, not steps in a sequence, and a directional
                // slide would imply an order that going backwards does not follow.
                if (initialState == Screen.Splash) {
                    fadeIn(tween(420, delayMillis = 120)) togetherWith
                        (fadeOut(tween(360)) + scaleOut(tween(360), targetScale = 1.08f))
                } else {
                    fadeIn(tween(300, delayMillis = 80)) togetherWith fadeOut(tween(200))
                }
            },
            label = "screen",
        ) { current ->
            when (current) {
                Screen.Splash -> SplashScreen()

                Screen.StorageSetup -> StorageSetupScreen(
                    // False in the foss variant, which has no Google code compiled into it at all,
                    // and false in a play build with no OAuth client id. Either way the button is
                    // shown greyed rather than omitted: an absent control reads as a feature that
                    // does not exist, a disabled one as a feature not available yet.
                    driveAvailable = BuildConfig.GOOGLE_AVAILABLE &&
                        Connectivity.hasInternetPermission(context),
                    driveUnavailableReason = when {
                        !BuildConfig.GOOGLE_AVAILABLE ->
                            "This is the Google-free build — it contains no Google libraries at all. " +
                                "Install the \"play\" variant if you want Drive."
                        else ->
                            "Obscura has no network access on this device, so it cannot reach Drive. " +
                                "On-device vaults are unaffected."
                    },
                    busy = busy,
                    onUseDevice = {
                        guarded {
                            repository.useDeviceStorage()
                            say("Vault will be kept on this device.")
                        }
                    },
                    onConnectDrive = {},
                    modifier = Modifier.padding(padding),
                )

                Screen.Phrase -> {
                    val material = reveal
                    if (material != null) {
                        RecoveryPhraseScreen(
                            phrase = material.phrase,
                            code = material.code,
                            onDone = { reveal = null },
                            onNotify = { say(it) },
                            modifier = Modifier.padding(padding),
                        )
                    }
                }

                Screen.Unlock -> UnlockScreen(
                    busy = busy,
                    error = unlockError,
                    canCreate = canCreate,
                    onUnlock = { password ->
                        guarded(onError = { unlockError = it }) {
                            val result = repository.unlock(password)
                            unlockError = result.message()
                            canCreate = result is VaultRepository.UnlockResult.NoVault
                        }
                    },
                    onUnlockWithPhrase = { typed ->
                        guarded(onError = { unlockError = it }) {
                            unlockError = repository.unlockWithPhrase(typed).message()
                        }
                    },
                    onCreate = { password ->
                        guarded(onError = { unlockError = it }) {
                            reveal = repository.createVault(password)
                            unlockError = null
                            canCreate = false
                        }
                    },
                    modifier = Modifier.padding(padding),
                )

                Screen.Main -> AnimatedContent(
                    targetState = section,
                    transitionSpec = {
                        // Sections slide in the direction they sit in the nav bar, so the bar reads
                        // as a row of places rather than a set of unrelated screens.
                        val forward = targetState.ordinal > initialState.ordinal
                        val direction = if (forward) 1 else -1
                        (slideInHorizontally(tween(260)) { it / 6 * direction } + fadeIn(tween(200)))
                            .togetherWith(
                                slideOutHorizontally(tween(200)) { -it / 6 * direction } + fadeOut(tween(140)),
                            )
                    },
                    label = "section",
                ) { currentSection ->
                    when (currentSection) {
                        Section.Files -> FilesScreen(
                            path = path,
                            entries = entries,
                            loading = listing,
                            error = listError,
                            busy = busy,
                            onOpen = { name ->
                                guarded { loadFolder(if (path.isEmpty()) name else "$path/$name") }
                            },
                            onUp = { guarded { loadFolder(path.substringBeforeLast('/', "")) } },
                            onRetry = { guarded { loadFolder(path) } },
                            onExport = {
                                saveAs(
                                    exportLauncher,
                                    "obscura-export-${System.currentTimeMillis() / 1000}.zip",
                                )
                            },
                            modifier = Modifier.padding(padding),
                        )

                        Section.Backup -> Column(
                            Modifier.padding(padding).fillMaxSize().verticalScroll(rememberScrollState()),
                        ) {
                            BackupScreen(
                                settings = settings,
                                status = backupStatus(settings.enabled, permission, repository),
                                permission = permission,
                                notificationsGranted = notificationsGranted,
                                onSettingsChange = { next ->
                                    repository.updateBackupSettings(next)
                                    if (next.enabled) BackupScheduler.enable(context, next)
                                    else BackupScheduler.disable(context)
                                },
                                onBackUpNow = {
                                    BackupScheduler.runNow(context, settings)
                                    say("Backup started.")
                                },
                                onPermissionResult = {
                                    permission = MediaPermissions.level(context)
                                    notificationsGranted = MediaPermissions.notificationsGranted(context)
                                    // Granting is the user saying yes to the thing they just
                                    // toggled, so finish the job rather than making them tap the
                                    // switch a second time.
                                    if (permission != MediaPermissions.Level.None && !settings.enabled) {
                                        val next = settings.copy(enabled = true)
                                        repository.updateBackupSettings(next)
                                        BackupScheduler.enable(context, next)
                                    }
                                },
                            )
                        }

                        Section.Settings -> Column(
                            Modifier.padding(padding).fillMaxSize().verticalScroll(rememberScrollState()),
                        ) {
                            SettingsScreen(
                                autoLockMinutes = repository.autoLockMinutes,
                                lockOnBackground = repository.lockOnBackground,
                                storageDescription = when (storageKind) {
                                    VaultRepository.STORAGE_DEVICE -> "On this device"
                                    VaultRepository.STORAGE_DRIVE ->
                                        "Google Drive folder: ${repository.driveFolderName}"
                                    else -> "Not configured"
                                },
                                storageDetail = when (storageKind) {
                                    VaultRepository.STORAGE_DEVICE ->
                                        "Kept in Obscura's private storage, excluded from Google's " +
                                            "device backup. Uninstalling the app deletes it."
                                    VaultRepository.STORAGE_DRIVE ->
                                        "Obscura only ever sees files it created here, plus anything " +
                                            "you hand it explicitly. It cannot read the rest of your Drive."
                                    else -> "No storage selected yet."
                                },
                                busy = busy,
                                onAutoLockChange = { repository.autoLockMinutes = it },
                                onLockOnBackgroundChange = { repository.lockOnBackground = it },
                                onLockNow = { guarded { repository.lock() } },
                                onExportVault = {
                                    exportLauncher.launch(
                                        "obscura-export-${System.currentTimeMillis() / 1000}.zip",
                                    )
                                },
                                onSaveKeyBackup = { askingForSeal = true },
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ObscuraScaffold(
    snackbar: SnackbarHostState,
    lockState: LockState,
    showChrome: Boolean,
    section: Section?,
    onSection: (Section) -> Unit,
    content: @Composable (PaddingValues) -> Unit,
) {
    Scaffold(
        topBar = {
            if (showChrome) {
                TopAppBar(
                    title = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            // The same mark as the splash and the unlock screen, at bar size — so
                            // the thing that opened for you stays visible while you use the app.
                            LockMark(state = lockState, size = 24.dp)
                            Text(
                                "OBSCURA",
                                style = MaterialTheme.typography.titleMedium,
                                color = Gold.primary,
                            )
                        }
                    },
                    colors = TopAppBarDefaults.topAppBarColors(
                        containerColor = MaterialTheme.colorScheme.background,
                        titleContentColor = MaterialTheme.colorScheme.onSurface,
                    ),
                )
            }
        },
        bottomBar = {
            if (section != null) {
                NavigationBar(containerColor = MaterialTheme.colorScheme.surface) {
                    Section.entries.forEach { item ->
                        NavigationBarItem(
                            selected = section == item,
                            onClick = { onSection(item) },
                            icon = {
                                // The glyph fills with gold on the selected tab rather than sitting
                                // next to a coloured pill, so the accent stays a single signal.
                                Box(Modifier.size(22.dp), contentAlignment = Alignment.Center) {
                                    AnimatedContent(
                                        targetState = section == item,
                                        transitionSpec = {
                                            (fadeIn(tween(160)) + scaleIn(tween(220), initialScale = 0.8f))
                                                .togetherWith(fadeOut(tween(120)))
                                        },
                                        label = "navIcon",
                                    ) { selected ->
                                        LockGlyph(
                                            size = if (selected) 20.dp else 17.dp,
                                            tint = if (selected) {
                                                Gold.bright
                                            } else {
                                                MaterialTheme.colorScheme.onSurfaceVariant
                                            },
                                        )
                                    }
                                }
                            },
                            label = { Text(item.label) },
                            colors = NavigationBarItemDefaults.colors(
                                selectedTextColor = Gold.bright,
                                unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                                indicatorColor = Gold.veil,
                            ),
                        )
                    }
                }
            }
        },
        snackbarHost = { SnackbarHost(snackbar) },
        containerColor = MaterialTheme.colorScheme.background,
        content = content,
    )
}

/**
 * Ask for a passphrase to seal the key backup with.
 *
 * Offered rather than required, and the copy has to carry why. The file is opened approximately
 * never, so the cost of sealing it lands entirely on whoever steals it; leaving it unsealed hands
 * them a wrapped key they can attack offline at full speed, which is the one thing no amount of
 * rate limiting anywhere can prevent.
 */
@Composable
private fun SealPassphraseDialog(onDismiss: () -> Unit, onConfirm: (String) -> Unit) {
    var passphrase by remember { mutableStateOf("") }

    androidx.compose.material3.AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text("Seal this backup?") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                Text(
                    "Sealing encrypts the whole file. Each guess against it then costs about half a " +
                        "gigabyte of memory and several seconds — you open it once, an attacker has " +
                        "to pay that every attempt.",
                    style = MaterialTheme.typography.bodyMedium,
                )
                androidx.compose.material3.OutlinedTextField(
                    value = passphrase,
                    onValueChange = { passphrase = it },
                    label = { Text("Passphrase") },
                    singleLine = true,
                    visualTransformation = androidx.compose.ui.text.input.PasswordVisualTransformation(),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(
                    "Use something different from your vault password — this file may end up " +
                        "somewhere the vault never goes.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
        },
        confirmButton = {
            androidx.compose.material3.TextButton(
                onClick = { onConfirm(passphrase) },
                enabled = passphrase.length >= 8,
            ) { Text("Seal and save") }
        },
        dismissButton = {
            androidx.compose.material3.TextButton(onClick = { onConfirm("") }) { Text("Save unsealed") }
        },
    )
}

/**
 * What to show under the backup switch.
 *
 * "On" is not a status — the useful question is whether it can actually do anything, and the two
 * common answers are "you have not granted access" and "the vault is locked so nothing can be
 * encrypted". Both look like silence otherwise.
 */
private fun backupStatus(
    enabled: Boolean,
    permission: MediaPermissions.Level,
    repository: VaultRepository,
): BackupStatus = when {
    !enabled -> BackupStatus.Off
    permission == MediaPermissions.Level.None ->
        BackupStatus.Blocked("Waiting for access to your photos.")
    else -> BackupStatus.UpToDate(repository.lastBackupRunAt, repository.totalBackedUp)
}
