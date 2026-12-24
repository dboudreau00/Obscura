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
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp

/** Where should the vault live? The first thing asked, and again when someone wants another place. */
@Composable
fun StorageSetupScreen(
    onUsePhone: () -> Unit,
    onPickFolder: () -> Unit,
    /** Null in the build without Google. */
    onConnectDrive: (() -> Unit)?,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(24.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
    ) {
        LockMark(state = LockState.Locked, size = 72.dp)
        Text("Where should your vault live?", style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Muted("Your files are encrypted on this phone before they are written anywhere.", Modifier.weight(1f))
            InfoBubble(
                title = "What this choice does not change",
                label = "about storage",
                body = listOf(
                    "Whoever keeps the storage gets files with meaningless names and contents. So this decides how safe your " +
                        "files are from getting lost, and not who can read them.",
                ),
            )
        }
        ObscuraCard(accent = true) {
            SectionTitle("On this phone")
            Muted("In a place that only Obscura can open.")
            Text(
                "Removing the app deletes it, and there is no other copy.",
                style = MaterialTheme.typography.bodySmall,
                color = ObscuraStatus.warn,
            )
            Button(onClick = onUsePhone, modifier = Modifier.fillMaxWidth()) { Text("Keep it on this phone") }
        }
        ObscuraCard {
            SectionTitle(
                "In a folder you choose",
                infoTitle = "A folder that is kept in sync",
                infoBody = listOf(
                    "An app such as Syncthing or Nextcloud can keep the folder on your computer as well. The desktop app opens the same vault there.",
                    "Choose the folder of a vault you have, or make a new folder for a new one. Android does not offer Downloads or the top of the storage.",
                ),
            )
            Muted("Other apps can copy it to other places. It stays when you remove Obscura.")
            OutlinedButton(onClick = onPickFolder, modifier = Modifier.fillMaxWidth()) { Text("Choose a folder") }
        }
        if (onConnectDrive != null) {
            ObscuraCard {
                SectionTitle(
                    "In Google Drive",
                    infoTitle = "What Obscura sees in your Drive",
                    infoBody = listOf(
                        "Only the folder called Obscura that it makes there. Google does not let it see any of your other files.",
                        "Leave everything in that folder as it is. The names in it look meaningless, and every one of them is needed.",
                    ),
                )
                Muted("In a folder called Obscura. Google keeps the files and cannot read them.")
                Text(
                    "Nobody has tried this with a real Google account yet. Keep another copy of your files.",
                    style = MaterialTheme.typography.bodySmall,
                    color = ObscuraStatus.warn,
                )
                OutlinedButton(onClick = onConnectDrive, modifier = Modifier.fillMaxWidth()) { Text("Connect Google Drive") }
            }
        }
    }
}
