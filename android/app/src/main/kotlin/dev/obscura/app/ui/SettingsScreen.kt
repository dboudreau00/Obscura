package dev.obscura.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/**
 * Security settings.
 *
 * Only controls that change behaviour live here. There is no "about" section and no toggle whose
 * effect is invisible — a settings screen full of decoration trains people not to read the one
 * setting that matters.
 */
@Composable
fun SettingsScreen(
    autoLockMinutes: Int,
    lockOnBackground: Boolean,
    storageDescription: String,
    storageDetail: String,
    busy: Boolean,
    onAutoLockChange: (Int) -> Unit,
    onLockOnBackgroundChange: (Boolean) -> Unit,
    onLockNow: () -> Unit,
    onExportVault: () -> Unit,
    onSaveKeyBackup: () -> Unit,
    modifier: Modifier = Modifier,
) {
    var minutes by remember { mutableIntStateOf(autoLockMinutes) }
    var background by remember { mutableStateOf(lockOnBackground) }

    Column(
        modifier = modifier.fillMaxWidth().padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Text("Security", style = MaterialTheme.typography.headlineSmall)

        ObscuraCard {
            SectionTitle(
                "Lock the vault after",
                infoTitle = "Why auto-lock is a security control",
                infoBody = listOf(
                    "The master key exists in memory only while the vault is open. This setting bounds " +
                        "how long that window is — which is the only defence available if the phone is " +
                        "compromised while unlocked.",
                    "The screen turning off always locks, whatever this is set to. That is the physical " +
                        "\"I have put this down\" moment, and it should not be configurable.",
                ),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                listOf(1, 5, 15, 60).forEach { option ->
                    FilterChip(
                        selected = minutes == option,
                        onClick = {
                            minutes = option
                            onAutoLockChange(option)
                        },
                        label = { Text(if (option >= 60) "1 hr" else "$option min") },
                    )
                }
            }

            Row(verticalAlignment = Alignment.CenterVertically) {
                // padEnd rather than plain weight: without it the subtitle runs under the switch,
                // which on a narrow screen clips the last word of the sentence.
                Column(Modifier.weight(1f).padding(end = 16.dp)) {
                    Text("Lock when I leave the app", style = MaterialTheme.typography.bodyLarge)
                    Muted("The screen turning off always locks, whatever this is set to.")
                }
                Switch(
                    checked = background,
                    onCheckedChange = {
                        background = it
                        onLockOnBackgroundChange(it)
                    },
                )
            }

            OutlinedButton(onClick = onLockNow, modifier = Modifier.fillMaxWidth()) {
                Text("Lock now")
            }
        }

        ObscuraCard {
            SectionTitle("Storage")
            Text(storageDescription, style = MaterialTheme.typography.bodyMedium)
            Muted(storageDetail)
        }

        ObscuraCard {
            SectionTitle(
                "Getting your files out",
                infoTitle = "Two different backups",
                infoBody = listOf(
                    "Export vault writes a ZIP of your files, decrypted, readable by anything. It is the " +
                        "escape hatch — the thing that makes this a place you keep files rather than a " +
                        "place they get stuck. The archive has no protection of its own.",
                    "Save key backup writes one small JSON file holding your wrapped keys and the vault " +
                        "id — no plaintext, no readable key. It covers the one failure that otherwise " +
                        "destroys a vault whose data is completely intact: the manifest going missing " +
                        "from storage.",
                    "The key backup is still worth protecting. Anyone holding it can try passwords " +
                        "against it offline, as fast as their hardware allows, with nothing rate-limiting " +
                        "them.",
                ),
            )
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                OutlinedButton(
                    onClick = onExportVault,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Export vault") }
                OutlinedButton(
                    onClick = onSaveKeyBackup,
                    enabled = !busy,
                    modifier = Modifier.weight(1f),
                ) { Text("Key backup") }
            }
        }

        ObscuraCard(danger = true) {
            SectionTitle(
                "If you forget your password",
                infoTitle = "Why nobody can reset it",
                infoBody = listOf(
                    "Your recovery phrase is the only other way in. Nobody — not Obscura, not Google — " +
                        "can reset it for you, because nobody else can read the vault.",
                    "That is what end-to-end encryption means, and it is not a limitation anyone can " +
                        "work around later. A reset button would mean somebody else could open your " +
                        "vault.",
                    "If you have lost the phrase but the vault is currently unlocked, issue a new one " +
                        "from the web console before you close it.",
                ),
            )
            Muted("Your 24-word recovery phrase is the only other way in.")
        }
    }
}
