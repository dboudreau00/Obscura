package dev.obscura.app.crypto

import android.os.Build
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import android.security.keystore.StrongBoxUnavailableException
import dev.obscura.crypto.ObscuraCrypto
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Biometric-gated device unlock, backed by Android Keystore (StrongBox where available).
 *
 * This is the "device" key wrap from docs/CRYPTO-SPEC.md §3.1. The KEK is a **non-exportable**
 * Keystore key, so the wrap is meaningful only on this physical device — which is the point: a
 * stolen backup of the vault manifest gains nothing from it.
 *
 * The password wrap always remains as the fallback. A device wrap is a convenience, never the only
 * way in; see docs/AUTH.md §1.4.
 */
class DeviceKeyStore(private val keyAlias: String = DEFAULT_ALIAS) {

    companion object {
        const val DEFAULT_ALIAS = "obscura.device.kek.v1"
        private const val PROVIDER = "AndroidKeyStore"
        private const val TAG_BITS = 128
    }

    private val keyStore: KeyStore = KeyStore.getInstance(PROVIDER).apply { load(null) }

    fun exists(): Boolean = keyStore.containsAlias(keyAlias)

    /**
     * Create the device key.
     *
     * `setUserAuthenticationRequired(true)` means every use needs a fresh biometric or device
     * credential. `setInvalidatedByBiometricEnrollment(true)` means enrolling a new fingerprint
     * destroys the key — deliberately, so that adding an attacker's finger cannot silently grant
     * access to an existing vault.
     */
    fun createKey(requireBiometric: Boolean = true, strongBox: Boolean = true): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, PROVIDER)
        val spec = KeyGenParameterSpec.Builder(
            keyAlias,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .setUserAuthenticationRequired(requireBiometric)
            .apply {
                if (requireBiometric && Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    setUserAuthenticationParameters(
                        0, // authenticate on every use rather than caching a validity window
                        KeyProperties.AUTH_BIOMETRIC_STRONG or KeyProperties.AUTH_DEVICE_CREDENTIAL,
                    )
                }
                // No SDK_INT guard: minSdk is 26, so this is always available. Not conditional on
                // StrongBox either — this is the flag that stops a newly enrolled fingerprint
                // opening an existing vault, and it must survive the no-StrongBox path.
                if (requireBiometric) {
                    setInvalidatedByBiometricEnrollment(true)
                }
                // StrongBox puts the key in dedicated secure hardware. Not every device has it, so
                // fall back rather than refusing to run — handled in [createKeyWithFallback].
                if (strongBox && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
                    setIsStrongBoxBacked(true)
                }
            }
            .build()

        generator.init(spec)
        return generator.generateKey()
    }

    /**
     * StrongBox is unavailable on many devices; retry without it rather than failing the unlock.
     *
     * **Only StrongBox is given up.** This previously caught every exception and rebuilt the key
     * from a bare spec, which silently dropped `setInvalidatedByBiometricEnrollment(true)` and
     * `setUserAuthenticationParameters` along with it. Since most hardware has no StrongBox, the
     * fallback was the common path — so on most devices the property [createKey] documents as its
     * reason for existing ("adding an attacker's finger cannot silently grant access to an existing
     * vault") was quietly absent, and the only signal was a key that worked fine.
     *
     * A weaker key is a legitimate trade for hardware that cannot do better. Getting one because an
     * unrelated call threw is not, so the catch names the exception it is willing to absorb and
     * every other failure propagates.
     */
    fun createKeyWithFallback(requireBiometric: Boolean = true): SecretKey =
        try {
            createKey(requireBiometric)
        } catch (error: Exception) {
            if (!isStrongBoxUnavailable(error)) throw error
            // Same spec minus StrongBox. Built by the same function so the security-relevant flags
            // cannot drift apart from the primary path the way they did before.
            createKey(requireBiometric, strongBox = false)
        }

    /**
     * StrongBoxUnavailableException is API 28+, and on some vendor images the failure surfaces as a
     * plain provider exception instead, so the type check is backed up by the message.
     */
    private fun isStrongBoxUnavailable(error: Throwable): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P &&
            error is StrongBoxUnavailableException
        ) {
            return true
        }
        return generateSequence(error) { it.cause }
            .any { it.message?.contains("StrongBox", ignoreCase = true) == true }
    }

    private fun secretKey(): SecretKey =
        (keyStore.getKey(keyAlias, null) as? SecretKey)
            ?: throw IllegalStateException("device key $keyAlias is missing")

    /**
     * Cipher for wrapping the master key. Hand this to `BiometricPrompt.authenticate` inside a
     * `CryptoObject` so the biometric result is cryptographically bound to this operation rather
     * than being a boolean the caller could bypass.
     */
    fun encryptCipher(): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, secretKey()) }

    fun decryptCipher(nonce: ByteArray): Cipher =
        Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, secretKey(), GCMParameterSpec(TAG_BITS, nonce))
        }

    /** Wrap the master key after a successful biometric prompt. Returns nonce + ciphertext. */
    fun wrapMasterKey(
        authenticatedCipher: Cipher,
        masterKey: ObscuraCrypto.MasterKey,
    ): Pair<ByteArray, ByteArray> = authenticatedCipher.iv to authenticatedCipher.doFinal(masterKey.raw)

    fun unwrapMasterKey(authenticatedCipher: Cipher, ciphertext: ByteArray): ObscuraCrypto.MasterKey =
        ObscuraCrypto.MasterKey(authenticatedCipher.doFinal(ciphertext))

    /**
     * Delete the key.
     *
     * Call this when biometric enrolment changes, i.e. when [KeyPermanentlyInvalidatedException] is
     * thrown. The correct recovery is to fall back to the password wrap and re-enrol the device —
     * never to crash, and never to silently drop the user's only unlock path.
     */
    fun deleteKey() {
        if (keyStore.containsAlias(keyAlias)) keyStore.deleteEntry(keyAlias)
    }

    fun isPermanentlyInvalidated(error: Throwable): Boolean =
        error is KeyPermanentlyInvalidatedException
}
