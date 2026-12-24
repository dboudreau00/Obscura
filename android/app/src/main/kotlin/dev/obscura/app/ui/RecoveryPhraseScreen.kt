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
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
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
        modifier.fillMaxSize().verticalScroll(scroll).imePadding().padding(horizontal = 20.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            Text(
                if (phrase.replaces) "Your new recovery phrase" else "Your recovery phrase",
                style = MaterialTheme.typography.headlineMedium,
                modifier = Modifier.weight(1f).semantics { heading() },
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
        // Not while three of them are asked for. By then they are not shown any more.
        if (!confirming) Text(
            "Write these 24 words down, in order. They open the vault if you forget the password, and they are shown only now." +
                if (phrase.replaces) " The old phrase works until you have confirmed them." else "",
            style = MaterialTheme.typography.bodyLarge, color = Words.quiet,
        )

        AnimatedContent(confirming, transitionSpec = { fadeIn(tween(220)) togetherWith fadeOut(tween(160)) }, label = "stage") { quiz ->
            Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                if (quiz) {
                    SectionTitle("Type three of them from your copy")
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
                    GoldButton("Done", ::check, Modifier.fillMaxWidth())
                    SecondButton("Show the words again", { confirming = false }, Modifier.fillMaxWidth())
                } else if (!visible) {
                    ObscuraCard {
                        Text("Make sure that nobody is looking at your screen.", style = MaterialTheme.typography.bodyLarge)
                        GoldButton("Show the words", { visible = true }, Modifier.fillMaxWidth())
                    }
                } else {
                    ObscuraCard {
                        PhraseGrid(words)
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            Text("Check value", style = MaterialTheme.typography.bodyMedium)
                            Text(remember(phrase) { RecoveryPhrase.fingerprint(RecoveryPhrase.decode(phrase.words)) }, style = MonoStyle, color = Gold.bright, fontSize = 20.sp)
                            InfoBubble(
                                title = "What the check value is for",
                                label = "about the check value",
                                body = listOf(
                                    "Type the phrase in later, and Obscura shows the same four characters if your copy is right. They give " +
                                        "away nothing about the phrase.",
                                ),
                            )
                            Spacer(Modifier.weight(1f))
                            Link("Copy", {
                                copy(context, phrase.words)
                                onNotify("Copied. Clear the clipboard when you have pasted it, because other apps can read it.")
                            }, color = Words.main)
                        }
                    }
                    GoldButton("I have written them down", { confirming = true }, Modifier.fillMaxWidth())
                }
            }
        }
        if (onKeepOld != null) Link("Not now", onKeepOld, Modifier.fillMaxWidth(), color = Words.quiet)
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
            .background(Color(0xFF0A0A10), MaterialTheme.shapes.extraSmall)
            .heightIn(min = 44.dp)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(
            "$number",
            style = MonoStyle, fontSize = 13.sp,
            color = Words.quiet,
            textAlign = TextAlign.End,
            modifier = Modifier.widthIn(min = 18.dp),
        )
        Text(word, style = MonoStyle, fontSize = 17.sp, color = Gold.bright, maxLines = 1)
    }
}

private fun copy(context: Context, text: String) {
    val clip = ClipData.newPlainText("Obscura recovery phrase", text)
    // Android 13 and later show what was copied. This tells them not to.
    clip.description.extras = android.os.PersistableBundle().apply { putBoolean("android.content.extra.IS_SENSITIVE", true) }
    context.getSystemService(ClipboardManager::class.java).setPrimaryClip(clip)
}
