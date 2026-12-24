package dev.obscura.app.vault

import android.content.Intent
import android.content.IntentSender

/**
 * Leave to use Google Drive, for the one folder that this app makes there.
 *
 * Only the `play` build has it. The `foss` build has no Google code in it at all and answers `driveAccess` with null.
 */
interface DriveAccess {
    /** Null when the app may use Drive already. Otherwise a page of Google's on which a person can allow it. */
    suspend fun ask(): IntentSender?

    /** What came back from that page. Fails when the answer was no. */
    fun answered(answer: Intent?)

    /**
     * What has to go along with every request to Drive. Blocks, and never shows anything. [refused] is one that Google
     * has just turned down.
     */
    fun token(refused: String?): String
}
