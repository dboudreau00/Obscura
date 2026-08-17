package dev.obscura.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.unit.dp

/**
 * First run: where should the vault live?
 *
 * This screen exists because the app previously had none, and the result was a dead end — the
 * unlock screen told the user to connect storage in Settings, and Settings had no way to connect
 * anything. A first run that cannot reach a working state is worse than a missing feature.
 *
 * On-device is offered first and works immediately. That ordering is deliberate: it is the option
 * that needs no account, no network, and no trust in anyone, which is the same argument the rest of
 * the product makes.
 */
@Composable
fun StorageSetupScreen(
    driveAvailable: Boolean,
    /** Shown under the greyed Drive button. Never blank — a disabled control owes an explanation. */
    driveUnavailableReason: String,
    busy: Boolean,
    onUseDevice: () -> Unit,
    onConnectDrive: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        LockMark(state = LockState.Locked, size = 72.dp)

        Text("Where should your vault live?", style = MaterialTheme.typography.headlineSmall)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Muted(
                "Either way, your files are encrypted on this device first. This only decides where " +
                    "the encrypted result is kept.",
                modifier = Modifier.weight(1f),
            )
            InfoBubble(
                title = "What the storage choice does not change",
                label = "about storage",
                body = listOf(
                    "Encryption happens on this phone, before anything is written. Whoever holds the " +
                        "storage — Google, or this device's filesystem — receives files with " +
                        "meaningless names and no readable contents.",
                    "So this choice is about durability and reach, not about who can read your photos. " +
                        "Nobody can read your photos.",
                ),
            )
        }

        ObscuraCard(accent = true) {
            SectionTitle("On this device")
            Muted(
                "Kept in Obscura's private storage. Nothing leaves the phone, no account is needed, " +
                    "and it is excluded from Google's device backup.",
            )
            Text(
                "The trade: uninstalling the app deletes it, and it is not on any other device.",
                style = MaterialTheme.typography.bodySmall,
                color = ObscuraStatus.warn,
            )
            Button(onClick = onUseDevice, enabled = !busy, modifier = Modifier.fillMaxWidth()) {
                Text("Keep it on this device")
            }
        }

        ObscuraCard {
            SectionTitle(
                "Google Drive",
                infoTitle = "What Obscura can see in your Drive",
                infoBody = listOf(
                    "It requests the drive.file scope only. That grants access to files this app " +
                        "creates, plus any file you hand it explicitly through Google's own picker — " +
                        "and nothing else in your Drive.",
                    "That scope is also non-restricted, so it does not drag in Google's annual " +
                        "third-party security assessment. Asking for broader access would be easier " +
                        "to build and worse for you.",
                ),
            )
            Muted(
                "Encrypted files sync to your Drive, so they survive losing the phone and can be " +
                    "opened from the web console. Google stores opaque blobs with opaque names.",
            )
            // Shown as a real, visibly disabled button rather than omitted.
            //
            // A control that simply is not there reads as a feature that does not exist; a greyed
            // one reads as a feature that is not available *yet*, which is the truth. The reason
            // sits directly under it, so nobody has to guess why it will not press.
            OutlinedButton(
                onClick = onConnectDrive,
                enabled = driveAvailable && !busy,
                modifier = Modifier.fillMaxWidth(),
            ) { Text("Connect Google Drive") }
            if (!driveAvailable) {
                Text(
                    driveUnavailableReason,
                    style = MaterialTheme.typography.bodySmall,
                    color = ObscuraStatus.muted,
                )
            }
        }

        ObscuraCard {
            SectionTitle("You can change this later")
            Muted(
                "Switching storage does not move an existing vault. Each location holds its own, " +
                    "with its own password.",
            )
        }
    }
}
