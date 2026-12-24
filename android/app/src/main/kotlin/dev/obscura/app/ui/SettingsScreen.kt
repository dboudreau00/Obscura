package dev.obscura.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.foundation.text.input.clearText
import androidx.compose.material3.FilterChip
import androidx.compose.material3.FilterChipDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.vault.Home
import dev.obscura.app.vault.VaultRepository.Seal

/** Only controls that change something. */
@Composable
fun SettingsScreen(model: AppModel, onExport: () -> Unit, onKeyBackup: (Seal) -> Unit, onMove: () -> Unit, modifier: Modifier = Modifier) {
    var sealing by remember { mutableStateOf(false) }
    var renewing by remember { mutableStateOf(false) }

    Column(
        modifier.fillMaxSize().verticalScroll(rememberScrollState()).imePadding().padding(start = 20.dp, end = 20.dp, bottom = 20.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        PageTitle("Settings")
        LockCard(model)

        HomeCard(model, onMove)
        PasswordCard(model)

        ObscuraCard {
            SectionTitle("Recovery phrase")
            Muted("The words cannot be shown again. If you do not have them any more, make new ones.")
            SecondButton("Make a new phrase", { renewing = true }, Modifier.fillMaxWidth())
        }

        ObscuraCard {
            SectionTitle(
                "Key backup",
                infoTitle = "What it is for",
                infoBody = listOf(
                    "One small file in the vault opens everything else. If it is lost or damaged, no password helps. A key backup is a copy of it.",
                    "It does not contain your files.",
                ),
            )
            SecondButton("Save a key backup", { sealing = true }, Modifier.fillMaxWidth())
        }

        ObscuraCard {
            SectionTitle("Export everything")
            Muted("A ZIP file with all your files, decrypted. Anyone can open it.")
            SecondButton("Export everything", onExport, Modifier.fillMaxWidth())
        }
    }

    if (renewing) {
        ConfirmDialog(
            title = "Make a new recovery phrase?",
            text = "You get 24 new words to write down. Once you have confirmed them, the old phrase no longer opens this vault.",
            confirm = "Make a new phrase",
            keep = "Cancel",
            onDismiss = { renewing = false },
            onConfirm = model.repository::makePhrase,
        )
    }
    if (sealing) {
        SealDialog(onDismiss = { sealing = false }) { seal ->
            sealing = false
            onKeyBackup(seal)
        }
    }
}

@Composable
private fun HomeCard(model: AppModel, onMove: () -> Unit) {
    val home by model.settings.home.collectAsState()
    var removing by remember { mutableStateOf(false) }
    LaunchedEffect(home) { model.lookForOldCopy() }
    ObscuraCard {
        when (val place = home) {
            is Home.Folder -> {
                SectionTitle("Where the vault is")
                Text("In the folder ${place.name}", style = MaterialTheme.typography.bodyMedium)
                if (model.hasOldCopy) {
                    Muted("The copy from before it was moved is still on this phone. New files are not in it.")
                    SecondButton("Remove the old copy", { removing = true }, Modifier.fillMaxWidth())
                }
            }
            is Home.Drive -> {
                SectionTitle("Where the vault is")
                Text("In Google Drive, in the folder Obscura", style = MaterialTheme.typography.bodyMedium)
                Caution("Nobody has tried this with a real Google account yet. Keep another copy of your files.")
            }
            else -> {
                SectionTitle(
                    "Where the vault is",
                    infoTitle = "Moving it to a folder",
                    infoBody = listOf(
                        "Every encrypted file is copied and compared, and only then is the folder used. The copy on the phone stays until you remove it.",
                        "Make a new folder for it. Android does not offer Downloads or the top of the storage.",
                    ),
                )
                Text("On this phone", style = MaterialTheme.typography.bodyMedium)
                Muted("Removing the app deletes it, and there is no other copy.")
                SecondButton("Move it to a folder", onMove, Modifier.fillMaxWidth())
            }
        }
    }
    if (removing) {
        ConfirmDialog(
            title = "Remove the old copy?",
            text = "The vault in the folder stays. Make sure that it opens there on your other devices first.",
            confirm = "Remove",
            onDismiss = { removing = false },
            onConfirm = model::removeOldCopy,
        )
    }
}

@Composable
private fun PasswordCard(model: AppModel) {
    val current = rememberSecret()
    val next = rememberSecret()
    val again = rememberSecret()
    var words by remember { mutableStateOf("") }
    var byPhrase by remember { mutableStateOf(false) }
    val check = remember(words) { PhraseCheck(words) }
    var isOpen by remember { mutableStateOf(false) }
    fun change() = model.changePassword(current.text.toString(), words.takeIf { byPhrase }, next.text.toString(), again.text.toString()) {
        listOf(current, next, again).forEach { it.clearText() }
        words = ""
        isOpen = false
    }
    ObscuraCard {
        SectionTitle(
            "Password",
            infoTitle = "What a new password does not do",
            infoBody = listOf(
                "It protects this vault from now on. Whoever copied the vault before can still open that copy with the old password.",
                "If you think that has happened, make a new vault and move your files there.",
            ),
        )
        if (!isOpen) {
            SecondButton("Change the password", { model.typedAgain(); isOpen = true }, Modifier.fillMaxWidth())
        } else {
            FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
                Option("Current password", !byPhrase) { byPhrase = false; model.typedAgain() }
                Option("Recovery phrase", byPhrase) { byPhrase = true; model.typedAgain() }
            }
            if (byPhrase) {
                PhraseField(words, { words = it; model.typedAgain() }, "Your 24 words", check)
            } else {
                SecretField(current, "Current password", isWrong = model.problem != null, onTyped = model::typedAgain)
            }
            SecretField(next, "New password", isWrong = model.problem != null, onTyped = model::typedAgain)
            SecretField(again, "The new password again", isWrong = model.problem != null, onTyped = model::typedAgain, onDone = ::change)
            Problem(model.problem)
            GoldButton("Change the password", ::change, Modifier.fillMaxWidth(), enabled = model.work == null && (!byPhrase || check.isComplete))
        }
    }
}

/** One of a few to choose from. The one that counts has a check as well as another color. */
@Composable
private fun Option(text: String, isChosen: Boolean, onChoose: () -> Unit) = FilterChip(
    selected = isChosen, onClick = onChoose, label = { Text(text, style = MaterialTheme.typography.labelLarge) },
    leadingIcon = if (isChosen) ({ Icon(ObscuraIcons.check, contentDescription = null, modifier = Modifier.size(16.dp)) }) else null,
    shape = MaterialTheme.shapes.extraSmall,
    colors = FilterChipDefaults.filterChipColors(
        containerColor = Ink.n700, labelColor = Words.main, selectedContainerColor = Color(0xFF352D20), selectedLabelColor = Gold.bright, selectedLeadingIconColor = Gold.bright,
    ),
    border = FilterChipDefaults.filterChipBorder(true, isChosen, borderColor = Ink.edge, selectedBorderColor = Gold.deep, selectedBorderWidth = 1.dp),
    modifier = Modifier.heightIn(min = 48.dp),
)

@Composable
private fun LockCard(model: AppModel) {
    val settings = model.settings
    var minutes by remember { mutableIntStateOf(settings.autoLockMinutes) }
    var onLeaving by remember { mutableStateOf(settings.lockOnBackground) }
    ObscuraCard {
        SectionTitle("Lock when not in use, after")
        FlowRow(horizontalArrangement = Arrangement.spacedBy(8.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            listOf(1, 5, 15, 60).forEach { option ->
                Option(if (option == 60) "1 hour" else "$option min", minutes == option) {
                    minutes = option
                    settings.autoLockMinutes = option
                }
            }
        }
        SettingRow("Lock when I leave the app", onLeaving, "The screen going dark always locks.") {
            onLeaving = it
            settings.lockOnBackground = it
        }
    }
}

/**
 * How the key backup is protected.
 *
 * Whoever gets the file can try passwords on it on their own computer, and nothing can slow that down but the cost of a
 * try. So sealing it is what the dialog leads to, and leaving it open takes a decision.
 */
@Composable
private fun SealDialog(onDismiss: () -> Unit, onChosen: (Seal) -> Unit) {
    val passphrase = rememberSecret()
    val again = rememberSecret()
    var problem by remember { mutableStateOf<String?>(null) }
    fun seal() {
        problem = when {
            passphrase.text.length < AppModel.MIN_PASSWORD -> "Use at least ${AppModel.MIN_PASSWORD} characters."
            passphrase.text.toString() != again.text.toString() -> "The two passphrases are not the same."
            else -> null
        }
        if (problem == null) onChosen(Seal.Passphrase(passphrase.text.toString()))
    }
    ObscuraDialog(
        "Seal the key backup", onDismiss,
        confirm = { Link("Seal and save", ::seal) },
        dismiss = { Link("Leave it open", { onChosen(Seal.None) }, color = Words.main) },
    ) {
        Column(Modifier.verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(12.dp)) {
            Text("Take a passphrase that is not your vault password. Each try at it costs 64 MB of memory and a few seconds.", style = MaterialTheme.typography.bodyMedium)
            SecretField(passphrase, "Passphrase", isWrong = problem != null, onTyped = { problem = null })
            SecretField(again, "The passphrase again", isWrong = problem != null, onTyped = { problem = null }, onDone = ::seal)
            Problem(problem)
        }
    }
}
