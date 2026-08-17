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
import androidx.compose.foundation.layout.Box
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
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import dev.obscura.crypto.RecoveryPhrase

/**
 * The recovery phrase: shown once, confirmed once, then gone.
 *
 * This screen is the highest-risk surface in the product. Everywhere else a mistake costs a retry;
 * here it costs the vault, permanently, with no support ticket behind it. So the flow is
 * deliberately slower than it needs to be:
 *
 * - the words start **covered**. A screen share, a shoulder, or the screenshot someone takes "to
 *   save it for later" are the realistic threats, and a phrase visible by default has already lost
 *   to all three. (FLAG_SECURE blocks the screenshot, which is exactly why the user must be told to
 *   write it down instead of assuming they can capture it.)
 * - the user is **quizzed on three positions** before continuing. Not ceremony — it is the only
 *   evidence available that the phrase left the screen. A checkbox saying "I saved it" is a checkbox.
 * - the check value gives them a way to verify a transcription later without the app.
 *
 * The escape hatch matters too: the same 32 bytes are also available as the short base32 code, for
 * people who would rather paste one string into a password manager than write out 24 words.
 * Refusing that would just push them to photograph the phrase, which is worse.
 */
@Composable
fun RecoveryPhraseScreen(
    phrase: String,
    code: String,
    rotated: Boolean = false,
    onDone: () -> Unit,
    onNotify: (String) -> Unit,
    modifier: Modifier = Modifier,
) {
    val context = LocalContext.current
    val words = remember(phrase) { phrase.split(" ") }
    val fingerprint = remember(phrase) {
        runCatching { RecoveryPhrase.fingerprint(RecoveryPhrase.decode(phrase)) }.getOrDefault("")
    }
    // Fixed for the life of this screen: re-rolling on every keystroke would let someone retry
    // their way past the quiz without ever knowing a word.
    val quizPositions = remember { RecoveryPhrase.confirmationPositions(3) }

    var revealed by remember { mutableStateOf(false) }
    var confirming by remember { mutableStateOf(false) }
    var showCode by remember { mutableStateOf(false) }
    var answers by remember { mutableStateOf(mapOf<Int, String>()) }
    var checked by remember { mutableStateOf(false) }

    fun correct(index: Int) = answers[index].orEmpty().trim().lowercase() == words.getOrNull(index)
    val allCorrect = quizPositions.all { correct(it) }

    Column(
        modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .imePadding()
            .padding(20.dp),
        verticalArrangement = Arrangement.spacedBy(16.dp),
    ) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(12.dp)) {
            LockMark(state = LockState.Unlocked, size = 34.dp)
            Text(
                if (rotated) "New recovery phrase" else "Your recovery phrase",
                style = MaterialTheme.typography.headlineSmall,
                modifier = Modifier.weight(1f),
            )
            InfoBubble(
                title = "Why 24 words?",
                label = "about the recovery phrase",
                body = listOf(
                    "The phrase carries 256 bits of randomness — the same secret as the short code, " +
                        "written in a form you can copy onto paper without misreading it.",
                    "Words fail loudly. A misspelling is not in the list, and a swapped pair fails the " +
                        "built-in checksum. A mistyped character in a base32 code fails silently, on " +
                        "the day you need it.",
                    "It is the standard BIP-39 English wordlist, so any offline tool that handles seed " +
                        "phrases can read it back. Obscura is not required to recover it.",
                ),
            )
        }

        Muted(
            if (rotated) {
                "The previous phrase stopped working the moment this one appeared. Replace whatever " +
                    "you wrote down before."
            } else {
                "Shown once. It is not stored anywhere and cannot be shown again."
            },
        )

        AnimatedContent(
            targetState = confirming,
            transitionSpec = { (fadeIn(tween(220))).togetherWith(fadeOut(tween(160))) },
            label = "phraseStage",
        ) { isConfirming ->
            if (!isConfirming) {
                Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    if (!revealed) {
                        ObscuraCard(accent = true) {
                            Text("Ready when you are", style = MaterialTheme.typography.titleMedium)
                            Muted(
                                "Make sure nobody is looking at your screen. Obscura blocks " +
                                    "screenshots, so you will need pen and paper — that is the point.",
                            )
                            Button(onClick = { revealed = true }, modifier = Modifier.fillMaxWidth()) {
                                Text("Reveal the phrase")
                            }
                        }
                    } else {
                        PhraseGrid(words)

                        Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                            OutlinedButton(
                                onClick = {
                                    copyToClipboard(context, phrase)
                                    onNotify("Copied. Clear your clipboard when you are done.")
                                },
                                modifier = Modifier.weight(1f),
                            ) { Text("Copy") }
                            OutlinedButton(
                                onClick = { showCode = !showCode },
                                modifier = Modifier.weight(1f),
                            ) { Text(if (showCode) "Hide short form" else "Short form") }
                        }

                        if (showCode) {
                            ObscuraCard {
                                Text(code, style = MaterialTheme.typography.bodyMedium.merge(MonoStyle))
                                Muted("The same secret in base32. Either one opens the vault.")
                            }
                        }

                        ObscuraCard(accent = true) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Text(
                                    fingerprint,
                                    style = MaterialTheme.typography.headlineSmall.merge(MonoStyle),
                                    color = Gold.bright,
                                )
                                Text(
                                    "check value",
                                    style = MaterialTheme.typography.labelSmall,
                                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.weight(1f),
                                )
                                InfoBubble(
                                    title = "What the check value is for",
                                    label = "about the check value",
                                    body = listOf(
                                        "Two bytes of a hash of the phrase. Type the phrase back in later " +
                                            "and Obscura shows the same four characters — so you can " +
                                            "verify a transcription without unlocking anything.",
                                        "It reveals nothing useful: 16 bits of a hash cannot be worked " +
                                            "backwards into a 256-bit secret. Write it at the top of the " +
                                            "page, not next to the words.",
                                    ),
                                )
                            }
                        }

                        Button(
                            onClick = { confirming = true },
                            modifier = Modifier.fillMaxWidth(),
                        ) { Text("I have written it down") }
                    }
                }
            } else {
                Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
                    Text(
                        "Three of them, to check the words actually left the screen.",
                        style = MaterialTheme.typography.bodyMedium,
                    )

                    quizPositions.forEach { position ->
                        OutlinedTextField(
                            value = answers[position].orEmpty(),
                            onValueChange = {
                                checked = false
                                answers = answers + (position to it)
                            },
                            label = { Text("Word ${position + 1}") },
                            singleLine = true,
                            isError = checked && !correct(position),
                            textStyle = MonoStyle.merge(MaterialTheme.typography.bodyLarge),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }

                    if (checked) {
                        Text(
                            if (allCorrect) {
                                "Matches."
                            } else {
                                "That is not what was on screen. Check your copy against the numbers."
                            },
                            style = MaterialTheme.typography.bodyMedium,
                            color = if (allCorrect) ObscuraStatus.good else MaterialTheme.colorScheme.error,
                        )
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(
                            onClick = { confirming = false },
                            modifier = Modifier.weight(1f),
                        ) { Text("Show it again") }

                        if (checked && allCorrect) {
                            Button(onClick = onDone, modifier = Modifier.weight(1f)) { Text("Done") }
                        } else {
                            Button(
                                onClick = { checked = true },
                                enabled = quizPositions.all { answers[it].orEmpty().isNotBlank() },
                                modifier = Modifier.weight(1f),
                            ) { Text("Check") }
                        }
                    }

                    ObscuraCard(danger = true) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Text(
                                "If you lose your password and this phrase, the files are gone.",
                                style = MaterialTheme.typography.bodyMedium,
                                modifier = Modifier.weight(1f),
                            )
                            InfoBubble(
                                title = "Why nobody can reset it",
                                label = "about unrecoverable loss",
                                body = listOf(
                                    "Your files are encrypted with a key that exists only on your " +
                                        "devices, wrapped under your password and this phrase. Nothing " +
                                        "outside this phone ever sees a key.",
                                    "That is the property you are here for. A reset button would mean " +
                                        "somebody else could open your vault, and no wording on this " +
                                        "screen would change that.",
                                ),
                            )
                        }
                    }
                }
            }
        }
    }
}

/**
 * Twenty-four numbered chips in two columns.
 *
 * Plain rows rather than a `LazyVerticalGrid`: this sits inside a vertically scrolling column, and a
 * lazy grid there either throws on unbounded height or needs a hard-coded one that goes wrong the
 * moment the font scale changes. Twenty-four items do not need laziness.
 */
@Composable
private fun PhraseGrid(words: List<String>) {
    Column(verticalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
        words.chunked(2).forEachIndexed { rowIndex, pair ->
            Row(horizontalArrangement = Arrangement.spacedBy(8.dp), modifier = Modifier.fillMaxWidth()) {
                pair.forEachIndexed { columnIndex, word ->
                    PhraseChip(rowIndex * 2 + columnIndex + 1, word, Modifier.weight(1f))
                }
                // Keeps the last row aligned when a phrase length is ever made odd.
                if (pair.size == 1) Box(Modifier.weight(1f))
            }
        }
    }
}

@Composable
private fun PhraseChip(number: Int, word: String, modifier: Modifier = Modifier) {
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
            fontSize = 11.sp,
            modifier = Modifier.width(18.dp),
        )
        Text(
            word,
            style = MaterialTheme.typography.bodyMedium.merge(MonoStyle),
            color = Gold.bright,
        )
    }
}

private fun copyToClipboard(context: Context, text: String) {
    val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
    // Marked sensitive so Android 13+ suppresses the clipboard preview toast, which would otherwise
    // render the first words of the phrase on screen for anyone standing nearby.
    val clip = ClipData.newPlainText("Obscura recovery phrase", text).apply {
        description.extras = android.os.PersistableBundle().apply {
            putBoolean("android.content.extra.IS_SENSITIVE", true)
        }
    }
    clipboard.setPrimaryClip(clip)
}
