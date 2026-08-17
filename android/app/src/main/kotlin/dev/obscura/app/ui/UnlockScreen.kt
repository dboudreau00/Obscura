package dev.obscura.app.ui

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.obscura.app.vault.VaultRepository
import dev.obscura.crypto.RecoveryPhrase

/**
 * The lock screen.
 *
 * The mark at the top is the whole status display: it sits closed, works visibly while Argon2
 * grinds, strains and drops back when the password is wrong, and swings open on success. On a phone
 * the mobile Argon2 profile takes a second or more, which is long enough for a spinner to feel like
 * a stall and long enough for a working lock to feel like something happening.
 *
 * Every failure mode gets its own sentence. The temptation is one "could not unlock" for
 * everything, but the three cases need genuinely different actions: a wrong password means try
 * again, no vault means create one, and unreachable storage means check the network — and telling
 * someone to hunt for a forgotten password when the real problem is an unconfigured account wastes
 * their time and teaches them to distrust the app.
 *
 * What is *not* distinguished, deliberately: wrong password from corrupt wrap from wrong vault.
 * Those collapse to one message because an attacker probing the vault must learn only "it failed".
 */
@Composable
fun UnlockScreen(
    busy: Boolean,
    error: String?,
    onUnlock: (String) -> Unit,
    onUnlockWithPhrase: (String) -> Unit,
    onCreate: (String) -> Unit,
    canCreate: Boolean,
    modifier: Modifier = Modifier,
) {
    var password by remember { mutableStateOf("") }
    var phrase by remember { mutableStateOf("") }
    var usePhrase by remember { mutableStateOf(false) }
    var reveal by remember { mutableStateOf(false) }

    // The mark's state is derived, never set: it cannot drift from what the screen is doing.
    val lockState = when {
        busy -> LockState.Working
        error != null -> LockState.Denied
        else -> LockState.Locked
    }

    val phraseWords = remember(phrase) { RecoveryPhrase.split(phrase) }
    val phraseValid = remember(phrase) { phraseWords.size == RecoveryPhrase.WORD_COUNT && RecoveryPhrase.isValid(phrase) }

    Box(modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.Center) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(18.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            LockMark(state = lockState, size = 88.dp)

            Text(
                "Unlock your vault",
                style = MaterialTheme.typography.headlineSmall,
                textAlign = TextAlign.Center,
            )
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                Muted("Nothing you type here leaves this device.")
                InfoBubble(
                    title = "What unlocking actually does",
                    label = "about unlocking",
                    body = listOf(
                        "Your password is stretched with Argon2id — deliberately slow and memory-hungry — " +
                            "into a key that unwraps the vault's master key. That is why this takes a " +
                            "second or two, and why a stolen copy of your vault is expensive to attack.",
                        "The master key exists in memory only while the vault is open, and locking " +
                            "overwrites the bytes rather than merely dropping the reference.",
                        "Nothing is sent anywhere to check the password. There is no server to ask.",
                    ),
                )
            }

            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                FilterChip(
                    selected = !usePhrase,
                    onClick = { usePhrase = false },
                    label = { Text("Password") },
                )
                FilterChip(
                    selected = usePhrase,
                    onClick = { usePhrase = true },
                    label = { Text("Recovery phrase") },
                )
            }

            if (!usePhrase) {
                OutlinedTextField(
                    value = password,
                    onValueChange = { password = it },
                    label = { Text("Vault password") },
                    singleLine = true,
                    enabled = !busy,
                    isError = error != null,
                    visualTransformation =
                        if (reveal) VisualTransformation.None else PasswordVisualTransformation(),
                    keyboardOptions = KeyboardOptions(imeAction = ImeAction.Go),
                    keyboardActions = KeyboardActions(
                        onGo = { if (password.isNotEmpty() && !busy) onUnlock(password) },
                    ),
                    trailingIcon = {
                        TextButton(onClick = { reveal = !reveal }) {
                            Text(if (reveal) "Hide" else "Show")
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                OutlinedTextField(
                    value = phrase,
                    onValueChange = { phrase = it },
                    label = { Text("Your 24 words") },
                    enabled = !busy,
                    isError = phraseWords.size == RecoveryPhrase.WORD_COUNT && !phraseValid,
                    minLines = 4,
                    textStyle = MonoStyle.merge(MaterialTheme.typography.bodyMedium),
                    modifier = Modifier.fillMaxWidth(),
                )
                // Live, and quiet about it: someone halfway through typing is not making an error.
                Muted(
                    when {
                        phrase.isBlank() -> "Capitals, line breaks and numbering are all fine."
                        phraseWords.size < RecoveryPhrase.WORD_COUNT ->
                            "${phraseWords.size} of ${RecoveryPhrase.WORD_COUNT} words"
                        phraseWords.size > RecoveryPhrase.WORD_COUNT ->
                            "${phraseWords.size} words — a phrase is ${RecoveryPhrase.WORD_COUNT}"
                        phraseValid -> "Valid phrase · check value ${checkValueOf(phrase)}"
                        else -> "Those 24 words do not check out — one is wrong or out of order."
                    },
                )
            }

            AnimatedVisibility(
                visible = error != null,
                enter = fadeIn() + expandVertically(),
                exit = fadeOut() + shrinkVertically(),
            ) {
                ObscuraCard(danger = true) {
                    Text(
                        error.orEmpty(),
                        style = MaterialTheme.typography.bodyMedium,
                        color = MaterialTheme.colorScheme.error,
                    )
                }
            }

            Button(
                onClick = { if (usePhrase) onUnlockWithPhrase(phrase) else onUnlock(password) },
                enabled = !busy && (if (usePhrase) phraseValid else password.isNotEmpty()),
                modifier = Modifier.fillMaxWidth(),
            ) {
                if (busy) {
                    CircularProgressIndicator(
                        Modifier.size(18.dp),
                        strokeWidth = 2.dp,
                        color = MaterialTheme.colorScheme.onPrimary,
                    )
                    Text("  Working…")
                } else {
                    Text(if (usePhrase) "Unlock with phrase" else "Unlock")
                }
            }

            AnimatedVisibility(visible = canCreate && !usePhrase, enter = fadeIn() + expandVertically()) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedButton(
                        onClick = { onCreate(password) },
                        enabled = password.length >= 8 && !busy,
                        modifier = Modifier.fillMaxWidth(),
                    ) { Text("No vault here yet — create one") }
                    Muted(
                        if (password.length in 1..7) {
                            "Use at least 8 characters for a new vault."
                        } else {
                            "Creating a vault also produces a 24-word recovery phrase. You will be " +
                                "shown it once."
                        },
                    )
                }
            }
        }
    }
}

/** The phrase's check value, or blank if it does not decode. */
private fun checkValueOf(phrase: String): String =
    runCatching { RecoveryPhrase.fingerprint(RecoveryPhrase.decode(phrase)) }.getOrDefault("")

/** Turns a [VaultRepository.UnlockResult] into something worth showing a person. */
fun VaultRepository.UnlockResult.message(): String? = when (this) {
    is VaultRepository.UnlockResult.Success -> null
    is VaultRepository.UnlockResult.NotConfigured ->
        "No storage connected yet. Choose where the vault should live first."
    is VaultRepository.UnlockResult.NoVault ->
        "No vault in this folder yet. Create one below, or check you picked the right account."
    is VaultRepository.UnlockResult.BadCredential ->
        "That password did not open the vault. Check it and try again."
    is VaultRepository.UnlockResult.Unavailable ->
        "Could not reach your storage: $reason"
}
