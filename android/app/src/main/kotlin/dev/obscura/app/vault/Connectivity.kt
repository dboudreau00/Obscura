package dev.obscura.app.vault

import android.content.Context
import android.content.pm.PackageManager
import java.io.IOException
import java.net.SocketException
import java.net.UnknownHostException

/**
 * Why a network operation failed, in terms a person can act on.
 *
 * This exists mostly for GrapheneOS, where `INTERNET` is a permission the user can revoke like any
 * other. That is a supported, sensible configuration for this app — a vault kept on the device needs
 * no network at all — but it turns every remote call into a `SecurityException` or an immediate DNS
 * failure, and the honest message for that is "you have turned off this app's network access", not
 * "check your connection".
 *
 * Getting that wrong sends someone to reboot their router over a setting they chose deliberately.
 */
object Connectivity {

    /** True when this app holds INTERNET at all. Revocable on GrapheneOS; always granted elsewhere. */
    fun hasInternetPermission(context: Context): Boolean =
        context.checkSelfPermission(android.Manifest.permission.INTERNET) ==
            PackageManager.PERMISSION_GRANTED

    /**
     * Turn a network failure into something worth showing.
     *
     * The permission is checked *first*, before the exception is inspected, because a revoked
     * INTERNET permission surfaces in several different shapes depending on the Android version and
     * whether DNS or the socket fails first — and all of them mean the same thing.
     */
    fun explain(context: Context, error: Throwable): String {
        if (!hasInternetPermission(context)) {
            return "Obscura does not have network access on this device, so it cannot reach your " +
                "storage provider. A vault kept on this device works without it — this only affects " +
                "Google Drive."
        }
        return when (error) {
            is SecurityException ->
                "Android blocked this app's network access. If you revoked its internet permission, " +
                    "that is why — on-device vaults still work."
            is UnknownHostException ->
                "Could not look up the storage provider's address. You may be offline."
            is SocketException, is IOException ->
                "Could not reach your storage provider: ${error.message ?: "the connection failed"}"
            else -> error.message ?: "Something went wrong reaching your storage provider."
        }
    }
}
