package dev.obscura.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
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
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import dev.obscura.app.vault.VaultRepository.NewPhrase
import dev.obscura.crypto.RecoveryPhrase

/**
 * The recovery phrase: shown, asked for, and gone.
 *
 * Everywhere else a mistake costs a retry. Here it costs the vault, with no support ticket behind it, so the way
 * through is slower than it needs to be:
 *
 * - The words start covered. A shoulder and a shared screen are the realistic threats.
 * - Three of them are asked for. A box to tick that says "I saved it" is a box to tick.
 * - A check value lets someone make sure of a copy later on.
 *
 * Copying is allowed. Refusing it would only make people take a photo of the page with another phone.
 */
@Composable
fun RecoveryPhraseScreen(
    phrase: NewPhrase,
    onNotify: (String) -> Unit,
    onDone: () -> Unit,
    modifier: Modifier = Modifier,
    /** Only for a phrase that replaces another one. */
    onKeepOld: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val words = remember(phrase) { phrase.words.split(" ") }
    // Chosen once. Other ones after each try would let someone guess their way through without knowing a word.
    val asked = remember(phrase) { RecoveryPhrase.confirmationPositions(3) }
    var visible by remember(phrase) { mutableStateOf(false) }
    var confirming by remember(phrase) { mutableStateOf(false) }
    var answers by remember(phrase) { mutableStateOf(mapOf<Int, String>()) }
    var checked by remember(phrase) { mutableStateOf(false) }
    fun isRight(position: Int) = answers[position].orEmpty().trim().equals(words[position], ignoreCase = true)
    fun check() {
        checked = true
        if (asked.all(::isRight)) onDone()
    }

    // The button is at the end of the words. The questions after it begin at the top, and on a small screen out of sight.
    val scroll = rememberScrollState()
    LaunchedEffect(confirming) { scroll.scrollTo(0) }

    Column(
        modifier.fillMaxSize().verticalScroll(scroll).imePadding().padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                if (phrase.replaces) "Your new recovery phrase" else "Your recovery phrase",
                style = MaterialTheme.typography.headlineSmall,
                modifier = Modifier.weight(1f),
            )
            InfoBubble(
                title = "Why words",
                label = "about the recovery phrase",
                body = listOf(
                    "They carry the same 256 random bits as a key file, in a form that can be copied onto paper. A misspelt word is " +
                        "not in the list, and two swapped ones fail a checksum, so mistakes show up when you type them.",
                    "It is the standard BIP-39 list. Other tools can read it back too.",
                ),
            )
        }
        Muted(
            "Write these 24 words down, in order. They open the vault if you forget the password, and they are shown only now." +
                if (phrase.replaces) " The old phrase works until you have confirmed them." else "",
        )

        AnimatedContent(confirming, transitionSpec = { fadeIn(tween(220)) togetherWith fadeOut(tween(160)) }, label = "stage") { quiz ->
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                if (quiz) {
                    Text("Type three of them from your copy.", style = MaterialTheme.typography.bodyLarge)
                    asked.forEach { position ->
                        WordField(
                            answers[position].orEmpty(),
                            { checked = false; answers = answers + (position to it) },
                            "Word ${position + 1}",
                            isWrong = checked && !isRight(position),
                            isLast = position == asked.last(),
                            onDone = ::check,
                        )
                    }
                    if (checked && !asked.all(::isRight)) Problem("These are not the words you were shown. Check your copy, or look at the words again.")
                    Button(onClick = ::check, modifier = Modifier.fillMaxWidth()) { Text("Done") }
                    OutlinedButton(onClick = { confirming = false }, modifier = Modifier.fillMaxWidth()) { Text("Show the words again") }
                } else if (!visible) {
                    ObscuraCard(accent = true) {
                        Text("Make sure that nobody is looking at your screen.", style = MaterialTheme.typography.bodyLarge)
                        Button(onClick = { visible = true }, modifier = Modifier.fillMaxWidth()) { Text("Show the words") }
                    }
                } else {
                    PhraseGrid(words)
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        Muted("Check value ${remember(phrase) { RecoveryPhrase.fingerprint(RecoveryPhrase.decode(phrase.words)) }}", Modifier.weight(1f))
                        InfoBubble(
                            title = "What the check value is for",
                            label = "about the check value",
                            body = listOf(
                                "Type the phrase in later, and Obscura shows the same four characters if your copy is right. They give " +
                                    "away nothing about the phrase.",
                            ),
                        )
                        OutlinedButton(onClick = {
                            copy(context, phrase.words)
                            onNotify("Copied. Clear the clipboard when you have pasted it, because other apps can read it.")
                        }) { Text("Copy") }
                    }
                    Button(onClick = { confirming = true }, modifier = Modifier.fillMaxWidth()) { Text("I have written them down") }
                }
            }
        }
        if (onKeepOld != null) TextButton(onClick = onKeepOld, modifier = Modifier.fillMaxWidth()) { Text("Not now") }
    }
}

/**
 * Twenty-four numbered words in two columns.
 *
 * Plain rows and not a lazy grid: inside a page that scrolls, a lazy one needs a fixed height, and that goes wrong as
 * soon as someone uses a larger font.
 */
@Composable
private fun PhraseGrid(words: List<String>) {
    Column(Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(8.dp)) {
        words.chunked(2).forEachIndexed { row, pair ->
            Row(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                pair.forEachIndexed { column, word -> PhraseWord(row * 2 + column + 1, word, Modifier.weight(1f)) }
            }
        }
    }
}

@Composable
private fun PhraseWord(number: Int, word: String, modifier: Modifier) {
    Row(
        modifier
            .border(1.dp, Ink.line, MaterialTheme.shapes.extraSmall)
            .background(Ink.n950, MaterialTheme.shapes.extraSmall)
            .padding(horizontal = 12.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Text(
            "$number",
            style = MaterialTheme.typography.labelSmall,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
            textAlign = TextAlign.End,
            modifier = Modifier.width(20.dp),
        )
        Text(word, style = MaterialTheme.typography.bodyMedium.merge(MonoStyle), color = Gold.bright)
    }
}

private fun copy(context: Context, text: String) {
    val clip = ClipData.newPlainText("Obscura recovery phrase", text)
    // Android 13 and later show what was copied. This tells them not to.
    clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}
