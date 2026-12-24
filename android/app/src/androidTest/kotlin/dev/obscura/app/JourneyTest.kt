package dev.obscura.app

import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Environment
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import dev.obscura.app.vault.Home
import dev.obscura.crypto.ObscuraVault
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.regex.Pattern
import java.util.zip.ZipInputStream

/**
 * One way through the whole app, on a device: the real screens, the system's own dialogs and the phone's list of photos.
 *
 *     ANDROID_SERIAL=emulator-5580 ./gradlew :app:connectedFossDebugAndroidTest
 *
 * It needs a phone in English and an app without a vault, and refuses to start over one. The photos and the folder it
 * makes are removed at the end. Photos that were on the phone before are backed up into its vault along with them, and
 * nothing happens to them.
 */
@RunWith(AndroidJUnit4::class)
class JourneyTest {
    private val context = InstrumentationRegistry.getInstrumentation().targetContext
    private val model get() = (context.applicationContext as ObscuraApplication).model
    private val device = UiDevice.getInstance(InstrumentationRegistry.getInstrumentation())
    private val photos = "/sdcard/DCIM/$NAME"
    private val folder = "/sdcard/Documents/$NAME"
    private val contents = LinkedHashMap<String, ByteArray>()

    private fun shell(command: String): String = device.executeShellCommand(command)

    // ── looking and tapping ──────────────────────────────────────────────────

    private fun find(what: BySelector, seconds: Long = 20): UiObject2 {
        val found = device.wait(Until.findObject(what), seconds * 1000)
        return found ?: throw AssertionError("waited $seconds s for $what, and the screen shows ${texts()}")
    }

    private fun see(text: String, seconds: Long = 20) = find(By.textContains(text), seconds)

    /** The screen can change between finding something and touching it. Then it is looked for again. */
    private fun steady(act: () -> Unit) {
        repeat(5) {
            try {
                return act()
            } catch (_: StaleObjectException) {
                Thread.sleep(300)
            }
        }
        act()
    }

    /** The button with this text, and not a title that says the same. In the app the text is a part of the button, in the system it is the button. */
    private fun button(text: String): UiObject2? =
        (device.findObjects(By.clickable(true).hasDescendant(By.text(text))) + device.findObjects(By.text(text).clickable(true)))
            .lastOrNull { it.visibleBounds.height() > 0 }

    /** Tap a button, and scroll down to it if need be. */
    private fun tap(text: String) = steady {
        for (attempt in 1..20) {
            device.waitForIdle()
            button(text)?.let { return@steady it.click() }
            if (attempt % 2 == 0) device.findObject(By.scrollable(true))?.scroll(Direction.DOWN, 0.6f) else Thread.sleep(500)
        }
        throw AssertionError("there is no button $text, and the screen shows ${texts()}")
    }

    private fun texts() = device.findObjects(By.text(Pattern.compile(".+"))).map { it.text }

    private fun type(field: Int, text: String) = steady {
        find(By.clazz("android.widget.EditText"))
        device.findObjects(By.clazz("android.widget.EditText"))[field].text = text
    }

    /** Back would leave the app when there is no keyboard to put away. */
    private fun hideKeyboard() {
        if ("mInputShown=true" in shell("dumpsys input_method")) device.pressBack()
    }

    /** Tap something that is not a button of the app. The last one: a title can say the same as the entry below it. */
    private fun touch(what: BySelector) = steady {
        find(what)
        device.findObjects(what).last().click()
    }

    /** One of the system's own buttons, by its place in their code and not by its words. */
    private fun touchSystem(id: String) = touch(By.res(Pattern.compile(".*:id/$id")))

    private fun until(what: String, seconds: Int = 60, condition: () -> Boolean) {
        repeat(seconds * 5) {
            if (condition()) return
            Thread.sleep(200)
        }
        throw AssertionError("waited $seconds s for: $what")
    }

    // ── before and after ─────────────────────────────────────────────────────

    @Before
    fun prepare() {
        assertEquals("This needs an app without a vault. Clear its data first.", null, model.settings.home.value)
        device.wakeUp()
        shell("wm dismiss-keyguard")
        shell("rm -rf $folder $photos")
        shell("mkdir -p $photos")
        repeat(PHOTOS) { makePhoto("journey_%03d.jpg".format(it), it) }
        shell(SCAN)
        context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    /** A photo that belongs to another app, as those from the camera do. */
    private fun makePhoto(name: String, seed: Int) {
        val bitmap = Bitmap.createBitmap(800, 600, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.HSVToColor(floatArrayOf(seed * 360f / PHOTOS, 0.6f, 0.8f)))
        for (x in 0 until 800) bitmap.setPixel(x, (x * (seed + 3)) % 600, Color.WHITE)
        val bytes = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it) }.toByteArray()
        contents[name] = bytes
        val file = File(context.getExternalFilesDir(null), name).apply { writeBytes(bytes) }
        shell("cp ${file.path} $photos/$name")
        file.delete()
    }

    @After
    fun cleanUp() {
        shell("cmd uimode night auto")
        shell("rm -rf $folder $photos")
        shell("rm -f ${Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)}/$ARCHIVE")
        // Takes what is gone out of the phone's list of photos.
        shell(SCAN)
    }

    /** Every photo of this test is in the open vault, with exactly its content. */
    private fun assertPhotosAreStored(vault: ObscuraVault) {
        val found = HashMap<String, ByteArray>()
        fun walk(folder: String) {
            for (entry in vault.list(folder)) {
                val path = if (folder.isEmpty()) entry.name else "$folder/${entry.name}"
                if (entry.isDirectory) walk(path) else if (entry.name in contents) found[entry.name] = vault.readFile(path)
            }
        }
        walk("Camera Roll")
        val wrong = contents.filter { (name, bytes) -> found[name]?.contentEquals(bytes) != true }.keys
        assertEquals("photos that are not in the vault as they were", emptySet<String>(), wrong)
    }

    private fun unlock() {
        see("Unlock your vault")
        type(0, PASSWORD)
        tap("Unlock")
        find(By.text("Lock"), 40)
    }

    // ── the way ──────────────────────────────────────────────────────────────

    @Test
    fun fromTheFirstStartToAnExport() {
        // Create a vault, and get dark mode in the middle of the recovery phrase.
        tap("Keep it on this phone")
        see("Create a vault")
        type(0, PASSWORD)
        type(1, PASSWORD)
        hideKeyboard()
        tap("Create vault")
        see("Your recovery phrase", 40)
        tap("Show the words")
        val words = checkNotNull(model.repository.phrase.value).words.split(" ")
        assertTrue("the words are on the screen", device.wait(Until.hasObject(By.text(words[0])), 5_000))
        for (night in listOf("yes", "no", "yes")) {
            shell("cmd uimode night $night")
            Thread.sleep(1_500)
            assertTrue("the words are still there", device.wait(Until.hasObject(By.text(words[0])), 5_000))
            assertEquals(words.joinToString(" "), model.repository.phrase.value?.words)
        }
        tap("I have written them down")
        see("Type three of them")
        device.findObjects(By.textStartsWith("Word ")).map { it.text.removePrefix("Word ").toInt() }.forEachIndexed { field, position -> type(field, words[position - 1]) }
        hideKeyboard()
        tap("Done")
        find(By.text("Lock"))

        // Back up the photos. The screen goes dark in the middle of it.
        tap("Backup")
        see("Off. New photos are not backed up")
        // The first switch on the page. The others are for what is backed up, and when.
        steady { find(By.checkable(true)).click() }
        touchSystem("permission_allow(_all)?_button")
        device.wait(Until.findObject(By.res(Pattern.compile(".*:id/permission_allow_button"))), 4_000)?.click()
        until("the first photos") { model.backup.state.value.stored >= 5 }
        device.sleep()
        until("the lock") { model.repository.locked.value }
        assertEquals(null, model.repository.current())
        Thread.sleep(2_000)
        val stored = model.backup.state.value.stored
        device.wakeUp()
        shell("wm dismiss-keyguard")
        unlock()
        until("the rest", 120) { model.backup.state.value.let { it.running == null && it.waiting == 0 && it.stored >= PHOTOS } }
        assertTrue("it was locked in the middle: $stored", stored < model.backup.state.value.stored)
        assertPhotosAreStored(checkNotNull(model.repository.current()))
        see("Everything is stored")

        // Move the vault into a folder, through the system's dialog.
        tap("Settings")
        tap("Move it to a folder")
        find(By.res(Pattern.compile(".*documentsui.*")))
        touch(By.text("Documents"))
        touchSystem("option_menu_create_dir")
        type(0, NAME)
        tap("OK")
        touch(By.res("android:id/button1").textContains("USE"))
        touch(By.res("android:id/button1").text(Pattern.compile("allow", Pattern.CASE_INSENSITIVE)))
        see("The vault is in the folder", 180)
        assertTrue(model.settings.home.value is Home.Folder)
        assertTrue("the manifest is there", "vault.obscura.json" in shell("ls $folder"))
        assertPhotosAreStored(checkNotNull(model.repository.current()))
        tap("Close")
        tap("Lock")
        unlock()
        assertPhotosAreStored(checkNotNull(model.repository.current()))

        // Take everything out again.
        tap("Export everything")
        // The dialog opens where the last one ended, which is the vault's own folder. Nothing readable is saved there.
        type(0, ARCHIVE)
        touch(By.res("android:id/button1"))
        see("inside the vault's own folder")
        assertTrue("nothing was saved into the vault", ARCHIVE !in shell("ls $folder"))
        tap("Export everything")
        touch(By.desc("Show roots"))
        touch(By.text("Downloads"))
        type(0, ARCHIVE)
        touch(By.res("android:id/button1"))
        see("exported", 180)
        val archive = HashMap<String, ByteArray>()
        val copy = File(context.getExternalFilesDir(null), ARCHIVE)
        shell("cp ${Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)}/$ARCHIVE ${copy.path}")
        ZipInputStream(copy.inputStream()).use { zip ->
            // Photos that were on the phone before are in it as well, and all of them together do not fit into memory.
            generateSequence { zip.nextEntry }.map { it.name.substringAfterLast('/') }.filter { it in contents }.forEach { archive[it] = zip.readBytes() }
        }
        copy.delete()
        assertEquals("photos that are not in the archive as they were", emptySet<String>(), contents.filter { (name, bytes) -> archive[name]?.contentEquals(bytes) != true }.keys)
    }

    private companion object {
        const val NAME = "ObscuraJourney"
        const val ARCHIVE = "obscura-journey.zip"
        const val PASSWORD = "correct horse 9"
        const val PHOTOS = 120
        const val SCAN = "content call --method scan_volume --uri content://media --arg external_primary"
    }
}
