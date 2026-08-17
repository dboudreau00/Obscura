package dev.obscura.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.vault.BackupSettings
import dev.obscura.app.vault.BackupStatus
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter

/**
 * Camera-roll backup settings.
 *
 * Modelled on Google Drive's and Google Photos' backup screens, because the shape is well-tested:
 * one prominent switch, a plain-language status line under it, then the conditions that govern when
 * it runs. Everything else stays out of the way.
 *
 * The one place this deliberately differs is the explanation. Drive tells you your photos are
 * backed up; this has to tell you something more specific and less comfortable — that encrypting
 * *before* upload is categorically different from importing later, because a photo Google already
 * has stays readable to Google for months even after deletion (docs/RESEARCH.md §3.6). That is the
 * entire reason this feature is worth more than the import paths, so it is stated on the screen
 * rather than in a help page nobody opens.
 */
@Composable
fun BackupScreen(
    settings: BackupSettings,
    status: BackupStatus,
    permission: MediaPermissions.Level,
    notificationsGranted: Boolean,
    onSettingsChange: (BackupSettings) -> Unit,
    onBackUpNow: () -> Unit,
    onPermissionResult: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current

    val mediaLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions(),
    ) { onPermissionResult() }

    val notificationLauncher = rememberLauncherForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { onPermissionResult() }

    Column(
        modifier = modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            LockMark(
                state = if (settings.enabled) LockState.Working else LockState.Locked,
                size = 30.dp,
            )
            Text(
                "Back up your camera roll",
                style = MaterialTheme.typography.headlineSmall,
                modifier = Modifier.weight(1f),
            )
        }

        // ── The master switch and its status ────────────────────────────────
        ObscuraCard(accent = settings.enabled) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(end = 16.dp)) {
                    Text("Automatic backup", style = MaterialTheme.typography.titleMedium)
                    Muted("New photos and videos are encrypted on this device, then uploaded.")
                }
                Switch(
                    checked = settings.enabled,
                    onCheckedChange = { wanted ->
                        if (!wanted) {
                            onSettingsChange(settings.copy(enabled = false))
                            return@Switch
                        }
                        // Ask at the moment the user expresses intent, not on first launch.
                        // A permission dialog before any context is the pattern that trains
                        // people to hit Deny.
                        if (permission == MediaPermissions.Level.None) {
                            mediaLauncher.launch(MediaPermissions.required())
                        } else {
                            onSettingsChange(settings.copy(enabled = true))
                        }
                    },
                )
            }

            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            StatusLine(status)
        }

        // ── Permission states ───────────────────────────────────────────────
        when (permission) {
            MediaPermissions.Level.None -> PermissionCard(
                title = "Obscura cannot see your photos",
                body =
                    "Backup needs access to your photos and videos to encrypt them. Obscura reads " +
                        "them, encrypts them on this device, and uploads only the encrypted result.",
                actionLabel = "Allow access",
                onAction = { mediaLauncher.launch(MediaPermissions.required()) },
                secondaryLabel = "Open settings",
                onSecondary = { context.openAppSettings() },
                tone = ObscuraStatus.bad,
            )

            MediaPermissions.Level.Partial -> PermissionCard(
                title = "Backing up selected photos only",
                body =
                    "You have given Obscura access to some of your library. It backs up what it can " +
                        "see — that is a perfectly good choice and nothing here will nag you to " +
                        "widen it. Tap below if you want to add more.",
                actionLabel = "Select more photos",
                onAction = { mediaLauncher.launch(MediaPermissions.required()) },
                secondaryLabel = null,
                onSecondary = {},
                tone = ObscuraStatus.warn,
            )

            MediaPermissions.Level.Full -> Unit
        }

        if (settings.enabled && !notificationsGranted) {
            PermissionCard(
                title = "Backup will run silently",
                body =
                    "Without notification access, long uploads cannot show progress and Android may " +
                        "stop them early. Backup still works; you just will not see it happening.",
                actionLabel = "Allow notifications",
                onAction = {
                    MediaPermissions.notificationPermission()?.let(notificationLauncher::launch)
                },
                secondaryLabel = null,
                onSecondary = {},
                tone = ObscuraStatus.warn,
            )
        }

        // ── Conditions ──────────────────────────────────────────────────────
        ObscuraCard {
            Column {
                SectionTitle(
                    "When to back up",
                    infoTitle = "How backup notices new photos",
                    infoBody = listOf(
                        "Android tells Obscura when the photo library changes, even while the app is " +
                            "closed. That is why this works without the app running — an in-app watcher " +
                            "would only ever see photos you took while looking at this screen.",
                        "A periodic sweep runs as well, in case a trigger is missed while the phone is " +
                            "asleep. So a new photo is normally encrypted within a minute or two, not " +
                            "instantly.",
                        "The vault has to be unlocked for anything to be encrypted. If it locks while a " +
                            "backup is pending, the photos wait rather than being skipped.",
                    ),
                    modifier = Modifier.padding(bottom = 6.dp),
                )

                SettingRow(
                    title = "Over Wi-Fi only",
                    subtitle = "Uploading a holiday of 4K video over mobile data is a real bill.",
                    checked = settings.wifiOnly,
                    enabled = settings.enabled,
                ) { onSettingsChange(settings.copy(wifiOnly = it)) }

                SettingRow(
                    title = "Only while charging",
                    subtitle = "Slower to catch up, easier on the battery.",
                    checked = settings.chargingOnly,
                    enabled = settings.enabled,
                ) { onSettingsChange(settings.copy(chargingOnly = it)) }

                SettingRow(
                    title = "Include videos",
                    subtitle = "Videos are large. Turning this off backs up photos only.",
                    checked = settings.includeVideo,
                    enabled = settings.enabled,
                ) { onSettingsChange(settings.copy(includeVideo = it)) }
            }
        }

        Button(
            onClick = onBackUpNow,
            enabled = settings.enabled && permission != MediaPermissions.Level.None,
            modifier = Modifier.fillMaxWidth(),
        ) { Text("Back up now") }

        // ── Why this matters ────────────────────────────────────────────────
        //
        // One line on the surface and the reasoning behind a tap. The full version is four
        // sentences about Google's deletion pipeline, and printing it under every screen is how you
        // train someone to stop reading the screen.
        ObscuraCard {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    "This is the only path with no readable copy on anyone else's servers.",
                    style = MaterialTheme.typography.bodyMedium,
                    color = Gold.bright,
                    modifier = Modifier.weight(1f),
                )
                InfoBubble(
                    title = "Why this beats importing later",
                    label = "about backing up before upload",
                    body = listOf(
                        "A photo encrypted before it is ever uploaded never exists in readable form " +
                            "outside this phone.",
                        "A photo already in Google Photos is a different situation. Deleting it puts it " +
                            "in the trash for 60 days, and after that Google's own pipeline takes " +
                            "around two months for active systems and up to six months in backups.",
                        "So an imported photo has roughly an eight-month tail during which Google can " +
                            "still read it, and no part of that can be shortened by anyone — including " +
                            "Google's support. This switch avoids the window entirely.",
                    ),
                )
            }
        }
    }
}

@Composable
private fun StatusLine(status: BackupStatus) {
    when (status) {
        is BackupStatus.Off -> Text(
            "Off. New photos are not being encrypted.",
            style = MaterialTheme.typography.bodyMedium,
            color = ObscuraStatus.muted,
        )

        is BackupStatus.Blocked -> Text(
            status.reason,
            style = MaterialTheme.typography.bodyMedium,
            color = ObscuraStatus.warn,
        )

        is BackupStatus.Idle -> Text(
            "On. Waiting for new photos.",
            style = MaterialTheme.typography.bodyMedium,
            color = ObscuraStatus.good,
        )

        is BackupStatus.Running -> Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp)
                Text(
                    "  Encrypting ${status.done} of ${status.total}",
                    style = MaterialTheme.typography.bodyMedium,
                )
            }
            LinearProgressIndicator(
                progress = { if (status.total == 0) 0f else status.done.toFloat() / status.total },
                modifier = Modifier.fillMaxWidth(),
            )
        }

        is BackupStatus.UpToDate -> Text(
            if (status.lastRunEpochSeconds == 0L) {
                "On. Nothing to back up yet."
            } else {
                "Up to date · ${status.itemsBackedUp} item(s) encrypted · last checked " +
                    formatWhen(status.lastRunEpochSeconds)
            },
            style = MaterialTheme.typography.bodyMedium,
            color = ObscuraStatus.good,
        )
    }
}

@Composable
private fun SettingRow(
    title: String,
    subtitle: String,
    checked: Boolean,
    enabled: Boolean,
    onChange: (Boolean) -> Unit,
) {
    Row(
        modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Column(Modifier.weight(1f).padding(end = 16.dp)) {
            Text(
                title,
                style = MaterialTheme.typography.bodyLarge,
                color = if (enabled) {
                    MaterialTheme.colorScheme.onSurface
                } else {
                    MaterialTheme.colorScheme.onSurfaceVariant
                },
            )
            Text(
                subtitle,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
        }
        Switch(checked = checked, onCheckedChange = onChange, enabled = enabled)
    }
}

@Composable
private fun PermissionCard(
    title: String,
    body: String,
    actionLabel: String,
    onAction: () -> Unit,
    secondaryLabel: String?,
    onSecondary: () -> Unit,
    tone: androidx.compose.ui.graphics.Color,
) {
    ObscuraCard {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            StatusPill(title, tone)
        }
        Muted(body)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = onAction) { Text(actionLabel) }
            if (secondaryLabel != null) {
                OutlinedButton(onClick = onSecondary) { Text(secondaryLabel) }
            }
        }
    }
}

/**
 * Open this app's settings page.
 *
 * Needed because Android stops showing the permission dialog after two denials — from then on the
 * only route is Settings, and an app that keeps firing a dialog the system will never display just
 * looks broken.
 */
private fun Context.openAppSettings() {
    runCatching {
        startActivity(
            Intent(
                Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                Uri.fromParts("package", packageName, null),
            ).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}

private val timeFormat = DateTimeFormatter.ofPattern("d MMM, HH:mm")

private fun formatWhen(epochSeconds: Long): String =
    Instant.ofEpochSecond(epochSeconds).atZone(ZoneId.systemDefault()).format(timeFormat)
