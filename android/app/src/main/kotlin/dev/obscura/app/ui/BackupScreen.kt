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
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.vault.Home
import dev.obscura.app.media.MediaPermissions
import dev.obscura.app.media.MediaPermissions.Level
import dev.obscura.app.quietly
import dev.obscura.app.sync.BackupState
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle

/** The camera-roll backup: on or off, how it is doing, and what stands in its way. */
@Composable
fun BackupScreen(model: AppModel, state: BackupState, modifier: Modifier = Modifier) {
    val context = LocalContext.current
    val settings by model.settings.backup.collectAsState()
    val home by model.settings.home.collectAsState()

    val askForNotifications = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) {}
    fun turnOn() {
        model.setBackup(settings.copy(enabled = true))
        // Refusing changes nothing but this: waiting photos are then only shown on this page.
        if (!MediaPermissions.notificationsGranted(context)) MediaPermissions.notificationPermission()?.let(askForNotifications::launch)
    }

    val askForPhotos = rememberLauncherForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        model.cameToFront()
        // Saying yes was the answer to the switch that was just touched, so it need not be touched again. And photos that
        // were just selected do not have to wait for the next one.
        if (model.photoAccess != Level.None) if (settings.enabled) model.backUpNow() else turnOn()
    }
    val askPhotos = { askForPhotos.launch(MediaPermissions.required()) }

    Column(
        modifier.verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        ObscuraCard(accent = settings.enabled) {
            Row(verticalAlignment = Alignment.CenterVertically) {
                Column(Modifier.weight(1f).padding(end = 16.dp)) {
                    Text("Back up new photos", style = MaterialTheme.typography.titleMedium)
                    Muted("Encrypted copies of your photos and videos go into the vault, with the place they were taken.")
                }
                Switch(
                    checked = settings.enabled,
                    // Asked for at the moment someone wants it. A question out of the blue teaches people to say no.
                    onCheckedChange = { on ->
                        if (!on) model.setBackup(settings.copy(enabled = false)) else if (model.photoAccess == Level.None) askPhotos() else turnOn()
                    },
                )
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Status(settings.enabled, model.photoAccess, state)
            if (settings.enabled) {
                Counts(state)
                Text(
                    "Backup runs while the vault is unlocked. Do not delete a photo until it is stored.",
                    style = MaterialTheme.typography.bodySmall,
                    color = ObscuraStatus.warn,
                )
                Button(
                    onClick = model::backUpNow,
                    enabled = state.running == null && model.photoAccess != Level.None,
                    modifier = Modifier.fillMaxWidth(),
                ) { Text("Back up now") }
            }
        }

        if (settings.enabled && model.photoAccess == Level.None) {
            Obstacle("Obscura may not see your photos. Allow it, or turn the backup off.", "Allow access", askPhotos, "Open settings") { context.openAppSettings() }
        }
        if (settings.enabled && model.photoAccess == Level.Partial) {
            Obstacle("Obscura sees only the photos you selected, and backs up those.", "Select more", askPhotos)
        }
        if (settings.enabled && model.photoAccess != Level.None && !model.keepsLocations) {
            Obstacle("Android takes the place out of every photo it gives to Obscura, so the copies are without it.", "Keep places", askPhotos, "Open settings") {
                context.openAppSettings()
            }
        } else if (state.withoutLocation > 0) {
            Obstacle(
                "${photos(state.withoutLocation)} stored without the place they were taken. Backing up again adds a complete copy of each one that has a place, " +
                    "and keeps the first.",
                "Back up again with places", model::backUpAgainWithLocations,
            )
        }

        if (settings.enabled && state.failed.isNotEmpty()) {
            ObscuraCard(danger = true) {
                SectionTitle("Not stored yet")
                Muted("These are tried again with every backup.")
                state.failed.take(20).forEach { (name, reason) ->
                    Column {
                        Text(name, style = MaterialTheme.typography.bodyMedium)
                        Muted(reason)
                    }
                }
                if (state.failed.size > 20) Muted("and ${state.failed.size - 20} more")
            }
        }

        ObscuraCard {
            if (home is Home.Drive) SettingRow("Only on Wi-Fi", settings.wifiOnly) { model.setBackup(settings.copy(wifiOnly = it)) }
            SettingRow("Only while charging", settings.chargingOnly) { model.setBackup(settings.copy(chargingOnly = it)) }
            SettingRow("Include videos", settings.includeVideo) { model.setBackup(settings.copy(includeVideo = it)) }
        }

        ObscuraCard {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("A photo encrypted before it is uploaded was never readable to anyone else.", style = MaterialTheme.typography.bodyMedium, modifier = Modifier.weight(1f))
                InfoBubble(
                    title = "Photos that are in Google Photos already",
                    label = "about photos in the cloud",
                    body = listOf(
                        "Deleting a photo there puts it into the trash for 60 days. After that Google takes about two months to remove it from " +
                            "its systems, and up to six months from its backups.",
                        "Nobody can shorten that. A photo that is stored here first and never uploaded there has no such time.",
                    ),
                )
            }
        }
    }
}

@Composable
private fun Status(enabled: Boolean, access: Level, state: BackupState) {
    val running = state.running
    when {
        !enabled -> StatusText("Off. New photos are not backed up.", ObscuraStatus.muted)
        running != null -> {
            val (done, total) = running
            StatusText("Storing ${minOf(done + 1, total)} of $total", MaterialTheme.colorScheme.onSurface)
            LinearProgressIndicator(progress = { if (total == 0) 0f else done.toFloat() / total }, modifier = Modifier.fillMaxWidth())
            Muted("The screen stays on while this page is open. When it goes dark the vault is locked, and the backup waits for you.")
        }
        access == Level.None -> StatusText("Waiting for access to your photos.", ObscuraStatus.warn)
        state.problem != null -> StatusText("Stopped. ${state.problem}", ObscuraStatus.bad)
        state.waiting > 0 -> StatusText("${photos(state.waiting)} waiting.", ObscuraStatus.warn)
        state.lastRunAt == 0L -> StatusText("On. Nothing to back up yet.", ObscuraStatus.good)
        else -> StatusText("Everything is stored.", ObscuraStatus.good)
    }
}

@Composable
private fun StatusText(text: String, color: androidx.compose.ui.graphics.Color) =
    Text(text, style = MaterialTheme.typography.bodyLarge, color = color)

@Composable
private fun Counts(state: BackupState) {
    Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(20.dp)) {
        listOf("Stored" to state.stored, "Waiting" to state.waiting, "Failed" to state.failed.size).forEach { (label, count) ->
            Column {
                Text("$count", style = MaterialTheme.typography.titleMedium)
                Muted(label)
            }
        }
        if (state.lastRunAt > 0) {
            Column {
                Text(
                    DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).format(Instant.ofEpochMilli(state.lastRunAt).atZone(ZoneId.systemDefault())),
                    style = MaterialTheme.typography.titleMedium,
                )
                Muted("Last run")
            }
        }
    }
}

private fun photos(count: Int) = if (count == 1) "1 photo" else "$count photos"

@Composable
fun SettingRow(title: String, checked: Boolean, detail: String? = null, onChange: (Boolean) -> Unit) {
    Row(Modifier.fillMaxWidth(), verticalAlignment = Alignment.CenterVertically) {
        // Room at the end. Without it the text runs under the switch on a narrow phone.
        Column(Modifier.weight(1f).padding(end = 16.dp)) {
            Text(title, style = MaterialTheme.typography.bodyLarge)
            if (detail != null) Muted(detail)
        }
        Switch(checked = checked, onCheckedChange = onChange)
    }
}

@Composable
private fun Obstacle(text: String, action: String, act: () -> Unit, second: String? = null, actSecond: () -> Unit = {}) {
    ObscuraCard {
        Text(text, style = MaterialTheme.typography.bodyMedium)
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            Button(onClick = act) { Text(action) }
            if (second != null) OutlinedButton(onClick = actSecond) { Text(second) }
        }
    }
}

/** Android stops showing its question after two refusals. From then on its settings are the only way. */
private fun Context.openAppSettings() {
    // Every Android has this page. If one does not, the button does nothing.
    quietly {
        startActivity(
            Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK),
        )
    }
}
