package dev.obscura.app.vault

import android.content.Context
import android.content.Intent
import android.content.IntentSender
import com.google.android.gms.auth.api.identity.AuthorizationRequest
import com.google.android.gms.auth.api.identity.AuthorizationResult
import com.google.android.gms.auth.api.identity.ClearTokenRequest
import com.google.android.gms.auth.api.identity.Identity
import com.google.android.gms.common.api.ApiException
import com.google.android.gms.common.api.CommonStatusCodes
import com.google.android.gms.common.api.Scope
import com.google.android.gms.tasks.Task
import com.google.android.gms.tasks.Tasks
import dev.obscura.crypto.ObscuraException
import dev.obscura.crypto.SignInRequiredException
import dev.obscura.crypto.StorageException
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.util.concurrent.ExecutionException

fun driveAccess(context: Context): DriveAccess? = GoogleDriveAccess(context.applicationContext)

/**
 * Asks Google Play services for leave to use Drive.
 *
 * Only for that: the app never learns who the person is, so there is no sign-in. Play services keeps the answer and hands
 * out tokens that last an hour. They are held in memory here and written down nowhere.
 *
 * None of this has met a real Google account. It follows Google's guide for authorization on Android as of December 2026.
 */
private class GoogleDriveAccess(context: Context) : DriveAccess {
    private val google = Identity.getAuthorizationClient(context)
    private var token: String? = null

    /**
     * `drive.file` and nothing else, ever. It covers what this app makes in Drive, and none of the files that are there
     * already.
     */
    private val request = AuthorizationRequest.builder().setRequestedScopes(listOf(Scope(DRIVE_FILE))).build()

    override suspend fun ask(): IntentSender? = withContext(Dispatchers.IO) {
        val result = result(google.authorize(request))
        val page = result.pendingIntent
        if (page == null) keep(result)
        page?.intentSender
    }

    override fun answered(answer: Intent?) {
        try {
            keep(google.getAuthorizationResultFromIntent(answer ?: throw refused()))
        } catch (error: ApiException) {
            throw explained(error)
        }
    }

    @Synchronized
    override fun token(refused: String?): String {
        token?.let { if (it != refused) return it }
        // Without this Play services hands out the same one again.
        if (refused != null) result(google.clearToken(ClearTokenRequest.builder().setToken(refused).build()))
        token = null
        val result = result(google.authorize(request))
        // Nobody may be looking, so no page is shown from here. The app offers to connect again.
        if (result.hasResolution()) throw SignInRequiredException()
        return keep(result)
    }

    @Synchronized
    private fun keep(result: AuthorizationResult): String {
        // The tick next to it can be taken off, and the page still ends well.
        if (DRIVE_FILE !in result.grantedScopes) throw refused()
        return (result.accessToken ?: throw refused()).also { token = it }
    }

    private fun refused() = ObscuraException("Google Drive is not connected, because Obscura was not allowed to use it. Nothing was changed.")

    private fun <T> result(task: Task<T>): T = try {
        Tasks.await(task)
    } catch (error: ExecutionException) {
        throw (error.cause as? ApiException)?.let(::explained) ?: error
    }

    private fun explained(error: ApiException): ObscuraException = when (error.statusCode) {
        CommonStatusCodes.CANCELED -> refused()
        CommonStatusCodes.NETWORK_ERROR, CommonStatusCodes.TIMEOUT -> StorageException("Google cannot be reached. Check the connection and try again.", error)
        CommonStatusCodes.API_NOT_CONNECTED -> StorageException("Google Drive needs Google Play services, and this phone has none that work. Choose another place.", error)
        CommonStatusCodes.DEVELOPER_ERROR -> StorageException("Google does not know this build of Obscura, so it cannot use Drive. Choose another place.", error)
        else -> StorageException("Google Play services reported a problem (${error.statusCode}). Try again.", error)
    }

    private companion object {
        const val DRIVE_FILE = "https://www.googleapis.com/auth/drive.file"
    }
}
