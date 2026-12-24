package dev.obscura.app.ui

import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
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
import androidx.compose.ui.composed
import androidx.compose.ui.focus.FocusRequester
import androidx.compose.ui.focus.focusRequester
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.unit.dp
import dev.obscura.app.AppModel
import dev.obscura.app.AppModel.Clash

/** Put the cursor here as soon as the field is on the screen. */
fun Modifier.focusAtOnce(): Modifier = composed {
    val focus = remember { FocusRequester() }
    LaunchedEffect(Unit) { focus.requestFocus() }
    focusRequester(focus)
}

/**
 * Ask for a name. [accept] does the work and tells what is wrong with the name, or null. Until then the dialog stays
 * open with everything that was typed.
 */
@Composable
fun NameDialog(
    title: String, initial: String, confirm: String, isFile: Boolean = false, onDismiss: () -> Unit, accept: (name: String, done: (String?) -> Unit) -> Unit,
) {
    // The ending says what kind of file it is, and is rarely what someone wants to change.
    val stem = if (isFile) initial.lastIndexOf('.').takeIf { it > 0 } ?: initial.length else initial.length
    var text by remember { mutableStateOf(TextFieldValue(initial, TextRange(0, stem))) }
    var problem by remember { mutableStateOf<String?>(null) }
    fun tryIt() {
        val name = text.text.trim()
        if (name.isEmpty()) return
        accept(name) { wrong -> if (wrong == null) onDismiss() else problem = wrong }
    }
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it; problem = null },
                    label = { Text("Name") },
                    singleLine = true,
                    isError = problem != null,
                    keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                    keyboardActions = KeyboardActions(onDone = { tryIt() }),
                    modifier = Modifier.fillMaxWidth().focusAtOnce(),
                )
                Problem(problem)
            }
        },
        confirmButton = { TextButton(onClick = ::tryIt) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text("Cancel") } },
    )
}

/** Asks before something that cannot be taken back. The way out is the one that changes nothing. */
@Composable
fun ConfirmDialog(title: String, text: String, confirm: String, keep: String = "Keep", onDismiss: () -> Unit, onConfirm: () -> Unit) {
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title) },
        text = { Text(text) },
        confirmButton = { TextButton(onClick = { onDismiss(); onConfirm() }) { Text(confirm) } },
        dismissButton = { TextButton(onClick = onDismiss) { Text(keep) } },
    )
}

/** A name is taken. The file that is there may be the only copy, so nothing is decided for anyone. */
@Composable
fun ClashDialog(question: AppModel.ClashQuestion) {
    var forAll by remember(question) { mutableStateOf(false) }
    AlertDialog(
        onDismissRequest = { question.answer(Clash.SKIP, false) },
        title = { Text("This name is taken") },
        text = {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                Text("There is already a file called ${question.name} here. If you replace it, the old one goes to the trash.")
                if (question.hasMore) {
                    Row(Modifier.fillMaxWidth().clickable { forAll = !forAll }, verticalAlignment = Alignment.CenterVertically) {
                        Checkbox(checked = forAll, onCheckedChange = { forAll = it })
                        Text("Do the same for the others")
                    }
                }
            }
        },
        confirmButton = { TextButton(onClick = { question.answer(Clash.KEEP_BOTH, forAll) }) { Text("Keep both") } },
        dismissButton = {
            Row {
                TextButton(onClick = { question.answer(Clash.SKIP, forAll) }) { Text("Skip") }
                TextButton(onClick = { question.answer(Clash.REPLACE, forAll) }) { Text("Replace") }
            }
        },
    )
}
