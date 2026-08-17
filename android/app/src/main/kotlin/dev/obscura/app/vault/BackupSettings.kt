package dev.obscura.app.vault

/**
 * Camera-roll backup preferences.
 *
 * Defaults chosen the way Google Drive and Photos choose theirs, and for the same reason: the
 * failure mode of an over-eager backup is a stranger's phone bill, and that is a real harm rather
 * than an inconvenience. So Wi-Fi only is on, video is on (people expect their videos backed up),
 * and charging-only is off (requiring it means most people's photos never back up at all).
 */
data class BackupSettings(
    val enabled: Boolean = false,
    val wifiOnly: Boolean = true,
    val chargingOnly: Boolean = false,
    val includeVideo: Boolean = true,
)

/** What the backup is doing right now, for the settings screen. */
sealed interface BackupStatus {
    data object Off : BackupStatus
    /** Enabled but missing something — permissions, a vault, or a connected account. */
    data class Blocked(val reason: String) : BackupStatus
    data object Idle : BackupStatus
    data class Running(val done: Int, val total: Int) : BackupStatus
    data class UpToDate(val lastRunEpochSeconds: Long, val itemsBackedUp: Int) : BackupStatus
}
