package dev.obscura.app.ui

import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.semantics.editableText
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import dev.obscura.crypto.RecoveryPhrase

/**
 * What the keyboard is told about a secret.
 *
 * Hiding the characters is only what the screen does. A keyboard that takes this for ordinary text suggests it, corrects
 * it, and may learn it. The type tells it not to.
 */
private fun secret(action: ImeAction) =
    KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false, imeAction = action)

/**
 * What someone types into a [SecretField].
 *
 * Not `rememberTextFieldState`, which every example uses: that one writes the text into the state Android saves for the
 * activity, and that goes to the disk.
 */
@Composable
fun rememberSecret(): TextFieldState = remember { TextFieldState() }

/** A password or passphrase. [onDone] is what the key at the corner of the keyboard does. */
@Composable
fun SecretField(
    secret: TextFieldState,
    label: String,
    enabled: Boolean = true,
    isWrong: Boolean = false,
    onTyped: () -> Unit = {},
    onDone: (() -> Unit)? = null,
) {
    // Typing a long password blind is how it ends up wrong.
    var visible by remember { mutableStateOf(false) }
    OutlinedSecureTextField(
        state = secret,
        label = { Text(label) },
        enabled = enabled,
        isError = isWrong,
        inputTransformation = InputTransformation { onTyped() },
        textObfuscationMode = if (visible) TextObfuscationMode.Visible else TextObfuscationMode.RevealLastTyped,
        keyboardOptions = secret(if (onDone == null) ImeAction.Next else ImeAction.Done),
        onKeyboardAction = if (onDone == null) null else KeyboardActionHandler { onDone() },
        trailingIcon = { TextButton(onClick = { visible = !visible }) { Text(if (visible) "Hide" else "Show") } },
        // This field covers the characters on the screen and still hands them in the clear to every app that may read
        // the screen for someone who cannot. Android's own password field does not, so neither does this one.
        modifier = Modifier.fillMaxWidth().semantics { if (!visible) editableText = AnnotatedString("•".repeat(secret.text.length)) },
    )
}

/** How far a typed recovery phrase is, and what is wrong with it once it has all its words. */
class PhraseCheck(typed: String) {
    private val count = RecoveryPhrase.split(typed).size
    private val fault = if (count < RecoveryPhrase.WORD_COUNT) null else try {
        RecoveryPhrase.decode(typed).fill(0)
        null
    } catch (error: RecoveryPhrase.PhraseException) {
        error.message
    }

    val isComplete = count >= RecoveryPhrase.WORD_COUNT && fault == null
    val isWrong = fault != null

    // Quiet about it: someone halfway through typing is not making a mistake.
    val hint = when {
        count == 0 -> ""
        fault != null -> fault
        isComplete -> "Check value ${RecoveryPhrase.fingerprint(RecoveryPhrase.decode(typed))}"
        else -> "$count of ${RecoveryPhrase.WORD_COUNT} words"
    }
}

@Composable
fun PhraseField(value: String, onChange: (String) -> Unit, label: String, check: PhraseCheck, enabled: Boolean = true) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        enabled = enabled,
        isError = check.isWrong,
        minLines = 4,
        textStyle = MonoStyle.merge(MaterialTheme.typography.bodyMedium),
        keyboardOptions = secret(ImeAction.Default),
        supportingText = { Text(check.hint) },
        modifier = Modifier.fillMaxWidth(),
    )
}

/** One word of the phrase, for the quiz. */
@Composable
fun WordField(value: String, onChange: (String) -> Unit, label: String, isWrong: Boolean, isLast: Boolean, onDone: () -> Unit) {
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        label = { Text(label) },
        singleLine = true,
        isError = isWrong,
        textStyle = MonoStyle.merge(MaterialTheme.typography.bodyLarge),
        keyboardOptions = secret(if (isLast) ImeAction.Done else ImeAction.Next),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        modifier = Modifier.fillMaxWidth(),
    )
}
