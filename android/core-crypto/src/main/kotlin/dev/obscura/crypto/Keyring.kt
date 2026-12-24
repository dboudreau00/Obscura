package dev.obscura.crypto

/**
 * Changing the ways into a vault: the password, the recovery phrase, and removing one that is lost.
 *
 * The same rules as `keyring.ts`. A change re-wraps the same master key and re-encrypts nothing, since every name
 * and every chunk is derived from that key. The consequence belongs on the screen that offers it: **whoever already
 * copied the vault folder can still open that copy with the old password.** The remedy for a password that is
 * really in someone else's hands is a new vault.
 */
object Keyring {

    /**
     * Replace the password.
     *
     * The current one is asked for even though the vault is open. It may have been opened with the phrase an hour
     * ago, and a phone left on a table must not be enough to take the vault over.
     *
     * [profile] is this build's choice and never the manifest's. Taking the cost from there would let an edited one
     * decide how weak the next password is.
     */
    fun changePassword(vault: ObscuraVault, current: String, next: String, profile: ObscuraVault.Argon2Profile) {
        val wrapId = vault.verifyPassword(current)
        // Derived before the manifest is read for the change, so that the gap between reading and writing it is
        // milliseconds and not the seconds Argon2 takes.
        val replacement = vault.newPasswordWrap(next, profile)
        vault.updateManifest { manifest ->
            val wraps = wrapsOf(manifest)
            val index = wraps.indexOfFirst { it["id"] == wrapId }
            if (index < 0) throw ObscuraException("The password was changed on another device. Lock the vault and open it again.")
            wraps[index] = replacement + ("label" to (wraps[index]["label"] ?: "Password"))
        }
    }

    /**
     * Replace a password that was forgotten, with the recovery phrase as the proof instead.
     *
     * The phrase is as good a proof as the old password, because either of them opens the vault by itself. A vault that
     * is open is not, for the reason given at [changePassword].
     */
    fun resetPassword(vault: ObscuraVault, recoverySecret: ByteArray, next: String, profile: ObscuraVault.Argon2Profile) {
        vault.verifyRecovery(recoverySecret)
        val replacement = vault.newPasswordWrap(next, profile)
        vault.updateManifest { manifest ->
            val wraps = wrapsOf(manifest)
            wraps.removeAll { it["type"] == "password" }
            wraps.add(0, replacement)
        }
    }

    /**
     * Make [recoverySecret] the only recovery phrase.
     *
     * The caller generates it with [RecoveryPhrase.generate] and shows it first, so that the old phrase keeps
     * working until the new one is known to be written down. Replacing, not adding: two live phrases are two chances
     * for the wrong person to hold one.
     */
    fun setRecoveryPhrase(vault: ObscuraVault, recoverySecret: ByteArray) {
        val wrap = vault.newRecoveryWrap(recoverySecret)
        vault.updateManifest { manifest ->
            val wraps = wrapsOf(manifest)
            wraps.removeAll { it["type"] == "recovery" }
            wraps.add(wrap)
        }
    }

    /**
     * Remove one way in, such as a passkey on a lost device.
     *
     * Refuses to remove the last one, and refuses to leave only device keys. Each of those lives in the secure
     * hardware of a single phone, so the vault would be one broken screen away from gone.
     */
    fun removeWrap(vault: ObscuraVault, wrapId: String) = vault.updateManifest { manifest ->
        val wraps = wrapsOf(manifest)
        if (!wraps.removeAll { it["id"] == wrapId }) {
            throw NotFoundException("That way in is not part of this vault any more.")
        }
        if (wraps.isEmpty()) throw ObscuraException("This is the only way into the vault. Add another one before you remove it.")
        if (wraps.all { it["type"] == "device" }) {
            throw ObscuraException(
                "Only device keys would be left, and each of them is lost with its phone. Set a password or a recovery phrase first.",
            )
        }
    }

    @Suppress("UNCHECKED_CAST")
    private fun wrapsOf(manifest: Map<String, Any?>) = manifest["keyWraps"] as MutableList<Map<String, Any?>>
}
