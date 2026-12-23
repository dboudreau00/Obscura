package dev.obscura.app.vault

/** When the camera roll is backed up, and what of it. */
data class BackupSettings(
    val enabled: Boolean = false,
    /** Only means something when the vault is reached over the network. */
    val wifiOnly: Boolean = true,
    val chargingOnly: Boolean = false,
    val includeVideo: Boolean = true,
)
