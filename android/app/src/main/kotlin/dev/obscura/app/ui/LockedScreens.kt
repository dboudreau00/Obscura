package dev.obscura.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.FilterChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableLongStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.crypto.VaultState
import kotlinx.coroutines.delay

/**
 * The screens before the vault is open.
 *
 * The mark at the top is the status display: closed, working while the password is stretched into a key, and dropping
 * back when it was wrong. On a phone that takes a second or more, which is long enough for a spinner to feel like a
 * stall.
 */
@Composable
private fun LockedPage(state: LockState, title: String, modifier: Modifier, content: @Composable ColumnScope.() -> Unit) {
    Box(modifier.fillMaxSize().imePadding(), contentAlignment = Alignment.Center) {
        Column(
            Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(24.dp),
            verticalArrangement = Arrangement.spacedBy(16.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
        ) {
            LockMark(state = state, size = 88.dp)
            Text(title, style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
            content()
        }
    }
}

private fun stateOf(model: AppModel) = when {
    model.work != null -> LockState.Working
    model.problem != null -> LockState.Denied
    else -> LockState.Locked
}

/** What is wrong with what was typed. */
@Composable
fun Problem(text: String?) {
    if (text != null) {
        Text(text, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.error, modifier = Modifier.fillMaxWidth())
    }
}

/** There is no vault here yet. Shown because someone looked, not because a password did not work. */
@Composable
fun CreateScreen(model: AppModel, modifier: Modifier = Modifier) {
    val password = rememberSecret()
    val again = rememberSecret()
    val idle = model.work == null
    fun create() = model.create(password.text.toString(), again.text.toString())

    LockedPage(stateOf(model), "Create a vault", modifier) {
        SecretField(password, "New password", enabled = idle, isWrong = model.problem != null, onTyped = model::typedAgain)
        SecretField(again, "The same password again", enabled = idle, isWrong = model.problem != null, onTyped = model::typedAgain, onDone = ::create)
        Problem(model.problem)
        Button(onClick = ::create, enabled = idle, modifier = Modifier.fillMaxWidth()) { Text("Create vault") }
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
            Muted("Nobody can reset this password. Next you get 24 words as a second way in.", Modifier.weight(1f))
            InfoBubble(
                title = "Why nobody can reset it",
                label = "about the password",
                body = listOf(
                    "The password is stretched into the key that opens your files, and it is not stored anywhere. There is no " +
                        "account and no server to ask.",
                    "The 24 words open the vault as well. They are for the day you forget the password.",
                ),
            )
        }
        AnotherPlace(model)
    }
}

/** The way out of a wrong turn: another folder than the one with the vault, or the phone. */
@Composable
private fun AnotherPlace(model: AppModel) {
    TextButton(onClick = { model.isChoosingHome = true }, enabled = model.work == null) { Text("Use another place") }
}

/** The folder is not there, or may not be used any more. Says which one, and takes nothing else in its place. */
@Composable
fun GoneScreen(model: AppModel, onPickFolder: () -> Unit, modifier: Modifier = Modifier) {
    LockedPage(LockState.Denied, "The vault folder is out of reach", modifier) {
        Explanation(model.gone.orEmpty())
        Button(onClick = model::look, modifier = Modifier.fillMaxWidth()) { Text("Try again") }
        OutlinedButton(onClick = onPickFolder, modifier = Modifier.fillMaxWidth()) { Text("Choose the folder again") }
        AnotherPlace(model)
    }
}

@Composable
private fun Explanation(text: String) = Text(
    text,
    style = MaterialTheme.typography.bodyMedium,
    color = MaterialTheme.colorScheme.onSurfaceVariant,
    textAlign = TextAlign.Center,
)

@Composable
fun UnlockScreen(model: AppModel, modifier: Modifier = Modifier) {
    val password = rememberSecret()
    var phrase by remember { mutableStateOf("") }
    var byPhrase by remember { mutableStateOf(false) }
    val check = remember(phrase) { PhraseCheck(phrase) }
    val idle = model.work == null

    // After the third wrong password each one costs a wait, and the button counts it down.
    val throttle = model.repository.throttle
    var wait by remember { mutableLongStateOf(throttle.remainingMs) }
    LaunchedEffect(model.work, model.problem) {
        do {
            wait = throttle.remainingMs
            delay(200)
        } while (wait > 0)
    }
    fun unlock() {
        if (idle && password.text.isNotEmpty() && throttle.remainingMs == 0L) model.unlock(password.text.toString())
    }

    LockedPage(stateOf(model), "Unlock your vault", modifier) {
        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
            FilterChip(selected = !byPhrase, onClick = { byPhrase = false; model.typedAgain() }, label = { Text("Password") })
            FilterChip(selected = byPhrase, onClick = { byPhrase = true; model.typedAgain() }, label = { Text("Recovery phrase") })
        }
        if (byPhrase) {
            PhraseField(phrase, { phrase = it; model.typedAgain() }, "Your 24 words", check, enabled = idle)
            Problem(model.problem)
            Button(onClick = { model.unlockWithPhrase(phrase) }, enabled = idle && check.isComplete, modifier = Modifier.fillMaxWidth()) {
                Text("Unlock with the phrase")
            }
        } else {
            SecretField(password, "Password", enabled = idle, isWrong = model.problem != null, onTyped = model::typedAgain, onDone = ::unlock)
            Problem(model.problem)
            Button(onClick = ::unlock, enabled = idle && password.text.isNotEmpty() && wait == 0L, modifier = Modifier.fillMaxWidth()) {
                Text(if (wait > 0) "Wait ${(wait + 999) / 1000} s" else "Unlock")
            }
        }
        AnotherPlace(model)
    }
}

/** Something is here that is or was a vault, and it cannot be opened. Never an offer to make a new one over it. */
@Composable
fun UnusableScreen(model: AppModel, modifier: Modifier = Modifier) {
    val found = model.found ?: return
    val title = if (found.state == VaultState.NEWER) "This vault needs a newer Obscura" else "This vault cannot be opened"
    LockedPage(LockState.Denied, title, modifier) {
        Explanation(found.problem?.message.orEmpty())
        AnotherPlace(model)
    }
}
