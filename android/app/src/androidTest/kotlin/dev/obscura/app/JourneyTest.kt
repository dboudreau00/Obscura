package dev.obscura.app

import android.app.Activity
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Color
import android.os.Build
import android.os.Environment
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.By
import androidx.test.uiautomator.BySelector
import androidx.test.uiautomator.Configurator
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import dev.obscura.app.vault.Home
import dev.obscura.crypto.IfExists
import dev.obscura.crypto.ObscuraVault
import dev.obscura.crypto.Trash
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.OutputStream
import java.security.MessageDigest
import java.time.LocalDate
import java.time.format.DateTimeFormatter
import java.util.regex.Pattern
import java.util.zip.ZipInputStream
import kotlin.random.Random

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

    /** The photos of this test by name, and the hash of each. */
    private val contents = LinkedHashMap<String, String>()

    private fun hash(read: (OutputStream) -> Unit): String {
        val digest = MessageDigest.getInstance("SHA-256")
        read(object : OutputStream() {
            override fun write(b: Int) = digest.update(b.toByte())
            override fun write(b: ByteArray, off: Int, len: Int) = digest.update(b, off, len)
        })
        return digest.digest().joinToString("") { "%02x".format(it) }
    }

    private fun shell(command: String): String = device.executeShellCommand(command)

    // ── looking and tapping ──────────────────────────────────────────────────

    private fun find(what: BySelector, seconds: Long = 20): UiObject2 {
        val found = device.wait(Until.findObject(what), seconds * 1000)
        return found ?: throw AssertionError("waited $seconds s for $what, and the screen shows ${texts()}")
    }

    private fun see(text: String, seconds: Long = 20) = find(By.textContains(text), seconds)

    /** The screen can change between finding something and touching it. Then it is looked for again. */
    private fun <T> steady(act: () -> T): T {
        repeat(5) {
            try {
                return act()
            } catch (_: StaleObjectException) {
                Thread.sleep(300)
            }
        }
        return act()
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

    private fun texts() = steady { device.findObjects(By.text(Pattern.compile(".+"))).map { it.text } }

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
        // Android 10 changed both how the list of photos is brought up to date and where a person looks for folders.
        shell("mkdir -p /sdcard/Documents")
        // A blinking cursor counts as movement on old versions, and waiting for it to end takes ten seconds each time.
        Configurator.getInstance().waitForIdleTimeout = 1_000
        repeat(PHOTOS) { makePhoto("journey_%03d.jpg".format(it), it) }
        updateTheListOfPhotos()
        context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
    }

    private fun updateTheListOfPhotos() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            shell("content call --method scan_volume --uri content://media --arg external_primary")
        } else {
            contents.keys.forEach { shell("am broadcast -a android.intent.action.MEDIA_SCANNER_SCAN_FILE -d file://$photos/$it") }
        }
    }

    /** What throws away a page that does not hold on to its content. */
    private fun shakeThePage(round: Int) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            shell("cmd uimode night ${if (round % 2 == 0) "no" else "yes"}")
        } else if (round % 2 == 0) {
            device.setOrientationLeft()
        } else {
            device.setOrientationNatural()
        }
    }

    /** A photo that belongs to another app, as those from the camera do. */
    private fun makePhoto(name: String, seed: Int) {
        val bitmap = Bitmap.createBitmap(320, 240, Bitmap.Config.ARGB_8888)
        bitmap.eraseColor(Color.HSVToColor(floatArrayOf(seed * 360f / PHOTOS, 0.6f, 0.8f)))
        val picture = ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, 95, it) }.toByteArray()
        // What comes after the end of a picture is ignored. It is here to make storing them take a while.
        val bytes = picture + Random(seed).nextBytes(400_000)
        contents[name] = hash { it.write(bytes) }
        val file = File(context.getExternalFilesDir(null), name).apply { writeBytes(bytes) }
        shell("cp ${file.path} $photos/$name")
        file.delete()
    }

    @After
    fun cleanUp() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) shell("cmd uimode night auto") else device.setOrientationNatural()
        resetTheScreen()
        shell("rm -rf $folder $photos")
        shell("rm -f ${Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)}/$ARCHIVE")
        // Takes what is gone out of the phone's list of photos.
        updateTheListOfPhotos()
    }

    /** Every photo of this test is in the open vault, with exactly its content. */
    private fun assertPhotosAreStored(vault: ObscuraVault) {
        val found = HashMap<String, String>()
        fun walk(folder: String) {
            for (entry in vault.list(folder)) {
                val path = if (folder.isEmpty()) entry.name else "$folder/${entry.name}"
                if (entry.isDirectory) walk(path) else if (entry.name in contents) found[entry.name] = hash { vault.readTo(path, it) }
            }
        }
        walk("Camera Roll")
        val wrong = contents.filter { (name, hash) -> found[name] != hash }.keys
        assertEquals("photos that are not in the vault as they were", emptySet<String>(), wrong)
    }

    /**
     * What only a real folder shows: what its provider does with names, and with a file that is moved because it is too
     * large to be copied.
     */
    private fun tryTheFolder(vault: ObscuraVault) {
        val bytes = ByteArray(40_000_000) { (it * 31 + 7).toByte() }
        val expected = hash { it.write(bytes) }
        vault.writeFile("Check/large.bin", bytes)
        val item = Trash.move(vault, "Check/large.bin")
        assertEquals(false, vault.exists("Check/large.bin"))
        assertEquals("Check/large.bin", Trash.restore(vault, item.id))
        vault.moveFile("Check/large.bin", "Check/moved.bin")
        vault.renameFolder("Check", "Checked")
        assertEquals("the large file is as it was", expected, hash { vault.readTo("Checked/moved.bin", it) })
        assertEquals("the second one steps aside", "Checked/moved (2).bin", vault.writeFile("Checked/moved.bin", byteArrayOf(1), IfExists.RENAME))
        vault.deletePermanently("Checked/moved (2).bin")
        vault.deletePermanently("Checked/moved.bin")
        // Brackets are what a provider makes of a taken name, and the other one is a write that never ended.
        val strangers = shell("find $folder -type f").lines().filter { "(" in it || it.endsWith(".tmp") }
        assertEquals("what should not lie in the folder", emptyList<String>(), strangers)
    }

    private fun unlock() {
        see("Forgot the password?")
        type(0, PASSWORD)
        tap("Unlock")
        find(By.text("Lock"), 40)
    }

    private fun drawn(): List<DrawnText> {
        var activity: Activity? = null
        InstrumentationRegistry.getInstrumentation().runOnMainSync { activity = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).firstOrNull() }
        return DrawnText.all(checkNotNull(activity) { "the app is not on the screen" })
    }

    /** What has no room on this page has dots, or it goes on in the next line. */
    private fun assertNothingIsCut(page: String) = assertEquals("cut without a sign on $page", emptyList<DrawnText>(), steady { drawn() }.filter { it.isCut })

    /**
     * The words are copied by hand, and nobody sees that a letter is missing. Here on the real page, on the narrowest
     * phone and with the system's own setting for large letters. [LettersTest] has the widest words.
     */
    private fun everyLetterIsThere(words: List<String>) {
        shell("wm density ${device.displayWidth / 2}")
        for (scale in listOf("1.15", "1.5", "2.0")) {
            shell("settings put system font_scale $scale")
            Thread.sleep(2_500)
            find(By.text("Your recovery phrase"))
            val page = drawn()
            for (word in words) {
                val all = page.filter { it.text == word }
                assertTrue("$word is on the page with letters of $scale", all.isNotEmpty())
                assertEquals("with letters of $scale", emptyList<DrawnText>(), all.filter { it.isCut || it.layout.lineCount > 1 })
            }
            assertNothingIsCut("the page with the words, with letters of $scale")
        }
        resetTheScreen()
        find(By.text("Your recovery phrase"))
    }

    private fun resetTheScreen() {
        shell("settings put system font_scale 1.0")
        shell("wm density reset")
        Thread.sleep(1_500)
    }

    /** Those of this test and any that were on the phone before. */
    private fun photosOnTheScreen() = texts().filter { it.endsWith(".jpg", ignoreCase = true) }

    /** The latest ones over the files, all of them by month, hidden from others, and some of them deleted and back. */
    private fun lookAtThePhotos() {
        tap("Files")
        see("Latest photos", 60)
        assertTrue("the newest are there: ${texts()}", photosOnTheScreen().size >= 3)
        see("files") // how many are in the folder of the backup
        assertNothingIsCut("the page of files")
        tap("View all")
        see(DateTimeFormatter.ofPattern("LLLL yyyy").format(LocalDate.now()))
        assertTrue("a page of them: ${texts()}", photosOnTheScreen().size > 5)
        assertNothingIsCut("the page of photos")

        tap("Hide photos")
        see("Show photos")
        assertEquals("no name of a photo", emptyList<String>(), photosOnTheScreen())
        device.pressBack()
        see("Latest photos")
        assertEquals("not here either", emptyList<String>(), photosOnTheScreen())
        tap("Show photos")
        tap("View all")

        // Two of them into the trash and back.
        val before = checkNotNull(model.index).photos.size
        until("the photos") { photosOnTheScreen().size > 5 }
        val (one, other) = photosOnTheScreen()
        steady { find(By.text(one)).longClick() }
        see("Rename")
        steady { find(By.text(other)).click() }
        see("2 chosen")
        tap("Delete")
        see("2 files moved to the trash")
        assertTrue("they are gone from the page", one !in texts() && other !in texts())
        tap("Undo")
        see("2 files restored")
        until("all of them again") { model.index?.photos?.size == before }

        // One of them large, far down on the page, and Back leads to where it was opened.
        steady { find(By.scrollable(true)).scroll(Direction.DOWN, 2f) }
        device.waitForIdle()
        val far = photosOnTheScreen().let { it[it.size / 2] }
        assertTrue("the page has moved", one !in texts())
        steady { find(By.text(far)).click() }
        see("Save a copy")
        device.pressBack()
        see("Hide photos")
        assertTrue("$far is still there: ${texts()}", device.wait(Until.hasObject(By.text(far)), 5_000))
        device.pressBack()
        see("Latest photos")

        // A question about a file does not outlive the open vault, and neither does the file's name.
        val name = photosOnTheScreen().first()
        steady { find(By.text(name)).longClick() }
        tap("Rename")
        find(By.desc("Name"))
        model.repository.lock()
        assertTrue("the question is gone", device.wait(Until.gone(By.desc("Name")), 5_000))
        assertTrue("no name of a file is left: ${texts()}", name !in texts())
        unlock()
        assertPhotosAreStored(checkNotNull(model.repository.current()))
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
        repeat(4) { round ->
            shakeThePage(round)
            Thread.sleep(1_500)
            assertTrue("the words are still there", device.wait(Until.hasObject(By.text(words[0])), 5_000))
            assertEquals(words.joinToString(" "), model.repository.phrase.value?.words)
        }
        everyLetterIsThere(words)
        tap("I have written them down")
        see("Type three of them")
        val asked = steady { device.findObjects(By.textStartsWith("Word ")).map { it.text.removePrefix("Word ").toInt() } }
        asked.forEachIndexed { field, position -> type(field, words[position - 1]) }
        hideKeyboard()
        tap("Done")
        find(By.text("Lock"))

        // Back up the photos. The screen goes dark in the middle of it.
        tap("Backup")
        see("Off. New photos are not backed up")
        // The first switch on the page. The others are for what is backed up, and when.
        steady { find(By.checkable(true)).click() }
        touchSystem("permission_allow(_all)?_button")
        // Newer versions have a second question, about notifications. The others have begun by now, and are fast.
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            steady { device.wait(Until.findObject(By.res(Pattern.compile(".*:id/permission_allow_button"))), 4_000)?.click() }
        }
        // Locked in the middle of it. By hand, because a fast phone is done before its screen has gone dark.
        while (model.backup.state.value.stored < 5) Thread.sleep(5)
        model.repository.lock()
        Thread.sleep(2_000)
        val stored = model.backup.state.value.stored
        assertEquals(null, model.repository.current())
        unlock()
        until("the rest", 120) { model.backup.state.value.let { it.running == null && it.waiting == 0 && it.stored >= PHOTOS } }
        assertTrue("it was locked in the middle: $stored", stored < model.backup.state.value.stored)
        assertPhotosAreStored(checkNotNull(model.repository.current()))
        see("Everything is stored")
        assertNothingIsCut("the page of the backup")

        lookAtThePhotos()

        // The screen going dark locks as well.
        device.sleep()
        until("the lock") { model.repository.locked.value }
        device.wakeUp()
        shell("wm dismiss-keyguard")
        unlock()

        // Move the vault into a folder, through the system's dialog.
        tap("Settings")
        see("Lock when not in use")
        assertNothingIsCut("the settings")
        tap("Move it to a folder")
        // The dialog opens in Documents. Older versions have the new folder in a menu.
        find(By.res(Pattern.compile(".*documentsui.*")))
        val newFolder = By.res(Pattern.compile(".*:id/option_menu_create_dir"))
        if (device.wait(Until.hasObject(newFolder), 5_000)) touch(newFolder) else { touch(By.desc("More options")); touch(By.text("New folder")) }
        type(0, NAME)
        tap("OK")
        touch(By.res("android:id/button1"))
        // Newer versions ask once more whether that is meant.
        steady { device.wait(Until.findObject(By.res("android:id/button1").text(Pattern.compile("allow", Pattern.CASE_INSENSITIVE))), 5_000)?.click() }
        see("The vault is in the folder", 180)
        assertTrue(model.settings.home.value is Home.Folder)
        assertTrue("the manifest is there", "vault.obscura.json" in shell("ls $folder"))
        assertPhotosAreStored(checkNotNull(model.repository.current()))
        tryTheFolder(checkNotNull(model.repository.current()))
        touch(By.desc("Close"))
        tap("Lock")
        unlock()
        assertPhotosAreStored(checkNotNull(model.repository.current()))

        // Take everything out again.
        tap("Export everything")
        find(By.clazz("android.widget.EditText"))
        if (device.hasObject(By.text(NAME))) {
            // It opened where the last dialog ended, which is the vault's own folder. Nothing readable is saved there.
            type(0, ARCHIVE)
            touch(By.res("android:id/button1"))
            see("inside the vault's own folder")
            assertTrue("nothing was saved into the vault", ARCHIVE !in shell("ls $folder"))
            tap("Export everything")
        }
        touch(By.desc("Show roots"))
        touch(By.text("Downloads"))
        type(0, ARCHIVE)
        touch(By.res("android:id/button1"))
        see("exported", 180)
        val archive = HashMap<String, String>()
        val copy = File(context.getExternalFilesDir(null), ARCHIVE)
        shell("cp ${Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS)}/$ARCHIVE ${copy.path}")
        ZipInputStream(copy.inputStream()).use { zip ->
            generateSequence { zip.nextEntry }.forEach { entry -> archive[entry.name.substringAfterLast('/')] = hash { zip.copyTo(it) } }
        }
        copy.delete()
        assertEquals("photos that are not in the archive as they were", emptySet<String>(), contents.filter { (name, hash) -> archive[name] != hash }.keys)
    }

    private companion object {
        const val NAME = "ObscuraJourney"
        const val ARCHIVE = "obscura-journey.zip"
        const val PASSWORD = "correct horse 9"
        const val PHOTOS = 120
    }
}
