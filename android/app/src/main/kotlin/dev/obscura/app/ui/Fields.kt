package dev.obscura.app.ui

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.text.input.InputTransformation
import androidx.compose.foundation.text.input.KeyboardActionHandler
import androidx.compose.foundation.text.input.TextFieldState
import androidx.compose.foundation.text.input.TextObfuscationMode
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedSecureTextField
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.OutlinedTextFieldDefaults
import androidx.compose.material3.TextFieldColors
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.editableText
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.obscura.crypto.RecoveryPhrase

/**
 * What the keyboard is told about a secret.
 *
 * Hiding the characters is only what the screen does. A keyboard that takes this for ordinary text suggests it, corrects
 * it, and may learn it. The type tells it not to.
 */
private fun secret(action: ImeAction) =
    KeyboardOptions(keyboardType = KeyboardType.Password, autoCorrectEnabled = false, imeAction = action)

/** Dark and sunken, with a gold edge while someone types. */
@Composable
fun fieldColors(rim: Color = Ink.edge): TextFieldColors = OutlinedTextFieldDefaults.colors(
    focusedContainerColor = Ink.sunken, unfocusedContainerColor = Ink.sunken, disabledContainerColor = Ink.sunken, errorContainerColor = Ink.sunken,
    focusedBorderColor = Gold.primary, unfocusedBorderColor = rim, disabledBorderColor = Ink.rim,
    cursorColor = Gold.bright, disabledTextColor = Words.quiet,
    focusedPlaceholderColor = Words.quiet, unfocusedPlaceholderColor = Words.quiet,
)

/** What a box is for stands over it, where it stays when something is typed. */
@Composable
private fun Labelled(label: String, box: @Composable (Modifier) -> Unit) = Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(7.dp)) {
    Label(label)
    box(Modifier.fillMaxWidth().heightIn(min = 52.dp).semantics { contentDescription = label })
}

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
    /** The one box on the page that everything waits for. */
    isFirst: Boolean = false,
    onTyped: () -> Unit = {},
    onDone: (() -> Unit)? = null,
) {
    // Typing a long password blind is how it ends up wrong.
    var visible by remember { mutableStateOf(false) }
    Labelled(label) { modifier ->
        OutlinedSecureTextField(
            state = secret,
            enabled = enabled,
            isError = isWrong,
            inputTransformation = InputTransformation { onTyped() },
            textObfuscationMode = if (visible) TextObfuscationMode.Visible else TextObfuscationMode.RevealLastTyped,
            keyboardOptions = secret(if (onDone == null) ImeAction.Next else ImeAction.Done),
            onKeyboardAction = if (onDone == null) null else KeyboardActionHandler { onDone() },
            trailingIcon = {
                val name = label.replaceFirstChar { it.lowercase() }
                IconAction(if (visible) ObscuraIcons.eyeOff else ObscuraIcons.eye, if (visible) "Hide: $name" else "Show: $name", { visible = !visible })
            },
            shape = MaterialTheme.shapes.extraSmall,
            colors = fieldColors(if (isFirst) Color(0xFFC0963D) else Ink.edge),
            // This field covers the characters on the screen and still hands them in the clear to every app that may read
            // the screen for someone who cannot. Android's own password field does not, so neither does this one.
            modifier = modifier.semantics { if (!visible) editableText = AnnotatedString("•".repeat(secret.text.length)) },
        )
    }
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
private fun wordStyle() = MaterialTheme.typography.bodyLarge.merge(MonoStyle).copy(color = Gold.bright, fontSize = 17.sp)

@Composable
fun PhraseField(value: String, onChange: (String) -> Unit, label: String, check: PhraseCheck, enabled: Boolean = true) = Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
    Labelled(label) { modifier ->
        OutlinedTextField(
            value = value,
            onValueChange = onChange,
            enabled = enabled,
            isError = check.isWrong,
            minLines = 4,
            textStyle = wordStyle(),
            keyboardOptions = secret(ImeAction.Default),
            shape = MaterialTheme.shapes.extraSmall,
            colors = fieldColors(),
            modifier = modifier,
        )
    }
    if (check.isWrong) Problem(check.hint) else if (check.hint.isNotEmpty()) Muted(check.hint)
}

/** One word of the phrase, for the quiz. */
@Composable
fun WordField(value: String, onChange: (String) -> Unit, label: String, isWrong: Boolean, isLast: Boolean, onDone: () -> Unit) = Labelled(label) { modifier ->
    OutlinedTextField(
        value = value,
        onValueChange = onChange,
        singleLine = true,
        isError = isWrong,
        textStyle = wordStyle(),
        keyboardOptions = secret(if (isLast) ImeAction.Done else ImeAction.Next),
        keyboardActions = KeyboardActions(onDone = { onDone() }),
        shape = MaterialTheme.shapes.extraSmall,
        colors = fieldColors(),
        modifier = modifier,
    )
}
