package dev.obscura.app

import android.content.Intent
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.key
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Density
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import dev.obscura.app.ui.BarItem
import dev.obscura.app.ui.Gold
import dev.obscura.app.ui.ObscuraTheme
import dev.obscura.app.ui.PhraseCheck
import dev.obscura.app.ui.PhraseField
import dev.obscura.app.ui.RecoveryPhraseScreen
import dev.obscura.app.ui.Section
import dev.obscura.app.ui.WordField
import dev.obscura.app.ui.bar
import dev.obscura.app.vault.VaultRepository.NewPhrase
import dev.obscura.crypto.RecoveryPhrase
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith

/**
 * A word of the recovery phrase that is cut off looks like a word, and whoever copies it has a phrase that opens nothing.
 *
 * So the pages with the words are drawn here with the widest ones there are, as narrow as phones are and with letters as
 * large as they can be set. Needs no vault and touches none.
 */
@RunWith(AndroidJUnit4::class)
class LettersTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private lateinit var activity: MainActivity

    /** The widest words of the list in the usual typefaces, in an order that has a right check value. No vault has this phrase. */
    private val words = (
        "tomorrow daughter language champion mushroom cinnamon congress exchange cupboard kangaroo announce decrease " +
            "response mechanic mountain remember resemble envelope sentence document december hedgehog purchase mosquito"
        ).split(" ")

    @Before
    fun start() {
        for (command in listOf("input keyevent KEYCODE_WAKEUP", "wm dismiss-keyguard")) instrumentation.uiAutomation.executeShellCommand(command).close()
        activity = instrumentation.startActivitySync(Intent(instrumentation.targetContext, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)) as MainActivity
    }

    @After
    fun finish() = instrumentation.runOnMainSync { activity.finish() }

    /**
     * A phone of [width] dp, with letters of [scale] times their usual size. Android 14 and later enlarge what is large
     * already by less than that. Before, everything grew by the same factor.
     */
    private inner class Phone(private val width: Int, private val scale: Float, private val isOlder: Boolean) {
        private val usual = Density(activity.resources.displayMetrics.widthPixels / width.toFloat(), scale)
        private val older = object : Density by usual {
            override fun TextUnit.toDp() = Dp(value * fontScale)
            override fun Dp.toSp() = (value / fontScale).sp
        }

        fun draw(content: @Composable () -> Unit): List<DrawnText> {
            instrumentation.runOnMainSync {
                activity.setContent {
                    CompositionLocalProvider(LocalDensity provides if (isOlder) older else usual) {
                        ObscuraTheme { key(this) { Box(Modifier.fillMaxSize()) { content() } } }
                    }
                }
            }
            settle()
            return DrawnText.all(activity)
        }

        fun drawTheWords(): List<DrawnText> {
            draw { RecoveryPhraseScreen(NewPhrase(words.joinToString(" "), replaces = true), onNotify = {}, onDone = {}, onKeepOld = {}) }
            DrawnText.tap(activity, "Show the words")
            settle()
            return DrawnText.all(activity)
        }

        override fun toString() = "$width dp, letters of $scale${if (isOlder) ", an older version" else ""}"
    }

    private fun settle() {
        instrumentation.waitForIdleSync()
        Thread.sleep(400)
        instrumentation.waitForIdleSync()
    }

    private val phones by lazy {
        listOf(320, 360, 412).flatMap { width -> listOf(1f, 1.15f, 1.3f, 1.5f, 2f).flatMap { scale -> listOf(Phone(width, scale, false), Phone(width, scale, true)) } }
    }

    private fun List<DrawnText>.assertWhole(word: String, on: Phone): DrawnText {
        val drawn = single { it.text == word }
        assertTrue("$on: $drawn", !drawn.isCut)
        assertEquals("$on: $drawn", 1, drawn.layout.lineCount)
        return drawn
    }

    private fun List<DrawnText>.columns() = words.size / filter { it.text in words }.map { it.top }.distinct().size

    @Test
    fun theWidestWordsHaveAllTheirLetters() {
        words.forEach { assertEquals(it, RecoveryPhrase.LONGEST_WORD, it.length) }
        for (phone in phones) {
            val page = phone.drawTheWords()
            words.forEach { page.assertWhole(it, phone) }
            page.assertWhole(RecoveryPhrase.fingerprint(RecoveryPhrase.decode(words.joinToString(" "))), phone)
            assertEquals("$phone: cut without a sign", emptyList<DrawnText>(), page.filter { it.isCut })
        }
    }

    @Test
    fun twoSideBySideWhereThereIsRoom() {
        for ((phone, columns) in listOf(Phone(360, 1f, false) to 2, Phone(412, 1f, false) to 2, Phone(360, 1.5f, true) to 1, Phone(320, 2f, false) to 1)) {
            assertEquals("$phone", columns, phone.drawTheWords().columns())
        }
    }

    /** Narrower than any phone, as beside another app: smaller letters, but all of them. */
    @Test
    fun evenWhereThereIsNoRoomForThem() {
        for (phone in listOf(Phone(220, 2f, false), Phone(220, 2f, true), Phone(170, 2f, false), Phone(170, 2f, true))) {
            val page = phone.drawTheWords()
            words.forEach { page.assertWhole(it, phone) }
        }
    }

    /** Its words cannot go on in a next line, and there are four of them side by side. */
    @Test
    fun theMenuHasRoomForItsWords() {
        val labels = Section.entries.map { it.label }
        for (phone in phones) {
            val page = phone.draw { Row(Modifier.fillMaxWidth().bar().padding(horizontal = 8.dp)) { Section.entries.forEach { BarItem(it.icon, it.label, Gold.bright, isCurrent = true) } } }
            labels.forEach { page.assertWhole(it, phone) }
        }
    }

    @Test
    fun whatIsTypedFromTheCopyCanBeCompared() {
        val phrase = words.joinToString(" ")
        for (phone in phones) {
            val page = phone.draw {
                // The margins of the page it is on.
                Column(Modifier.fillMaxWidth().verticalScroll(rememberScrollState()).padding(28.dp)) {
                    PhraseField(phrase, {}, "Your 24 words", PhraseCheck(phrase))
                    WordField(words[4], {}, "Word 5", isWrong = false, isLast = true, onDone = {})
                }
            }
            assertEquals("$phone: cut without a sign", emptyList<DrawnText>(), page.filter { it.isCut })
            page.assertWhole(words[4], phone)
            val box = page.single { it.text == phrase }.layout
            val ends = (0 until box.lineCount - 1).map { phrase.substring(0, box.getLineEnd(it, visibleEnd = true)) }
            assertEquals("$phone: a line ends in the middle of a word", emptyList<String>(), ends.map { it.substringAfterLast(' ') }.filter { it !in words })
        }
    }
}
