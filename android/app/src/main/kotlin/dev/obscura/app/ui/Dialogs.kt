package dev.obscura.app.ui

import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Checkbox
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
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
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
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

/** A question over the page. */
@Composable
fun ObscuraDialog(title: String, onDismiss: () -> Unit, confirm: @Composable () -> Unit, dismiss: @Composable () -> Unit, content: @Composable () -> Unit) {
    val shape = MaterialTheme.shapes.medium
    AlertDialog(
        onDismissRequest = onDismiss,
        title = { Text(title, style = MaterialTheme.typography.headlineSmall) },
        text = content,
        confirmButton = confirm,
        dismissButton = dismiss,
        shape = shape,
        containerColor = Ink.n800,
        textContentColor = Words.main,
        modifier = Modifier.border(1.dp, Gold.deep, shape),
    )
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
    ObscuraDialog(title, onDismiss, confirm = { Link(confirm, ::tryIt) }, dismiss = { Link("Cancel", onDismiss, color = Words.main) }) {
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            OutlinedTextField(
                value = text,
                onValueChange = { text = it; problem = null },
                singleLine = true,
                isError = problem != null,
                keyboardOptions = KeyboardOptions(autoCorrectEnabled = false, imeAction = ImeAction.Done),
                keyboardActions = KeyboardActions(onDone = { tryIt() }),
                shape = MaterialTheme.shapes.extraSmall,
                colors = fieldColors(),
                modifier = Modifier.fillMaxWidth().focusAtOnce().semantics { contentDescription = "Name" },
            )
            Problem(problem)
        }
    }
}

/** Asks before something that cannot be taken back. The way out is the one that changes nothing. */
@Composable
fun ConfirmDialog(title: String, text: String, confirm: String, keep: String = "Keep", onDismiss: () -> Unit, onConfirm: () -> Unit) {
    ObscuraDialog(title, onDismiss, confirm = { Link(confirm, { onDismiss(); onConfirm() }, color = Words.main) }, dismiss = { Link(keep, onDismiss) }) {
        Text(text, style = MaterialTheme.typography.bodyMedium)
    }
}

/** A name is taken. The file that is there may be the only copy, so nothing is decided for anyone. */
@Composable
fun ClashDialog(question: AppModel.ClashQuestion) {
    var forAll by remember(question) { mutableStateOf(false) }
    ObscuraDialog(
        "This name is taken", { question.answer(Clash.SKIP, false) },
        confirm = { Link("Keep both", { question.answer(Clash.KEEP_BOTH, forAll) }) },
        dismiss = {
            Row {
                Link("Skip", { question.answer(Clash.SKIP, forAll) }, color = Words.main)
                Link("Replace", { question.answer(Clash.REPLACE, forAll) }, color = Words.main)
            }
        },
    ) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Text("There is already a file called ${question.name} here. If you replace it, the old one goes to the trash.", style = MaterialTheme.typography.bodyMedium)
            if (question.hasMore) {
                Row(Modifier.fillMaxWidth().toggleable(forAll, role = Role.Checkbox) { forAll = it }.heightIn(min = 48.dp), verticalAlignment = Alignment.CenterVertically) {
                    Checkbox(checked = forAll, onCheckedChange = null, modifier = Modifier.padding(end = 12.dp))
                    Text("Do the same for the others", style = MaterialTheme.typography.bodyMedium)
                }
            }
        }
    }
}
