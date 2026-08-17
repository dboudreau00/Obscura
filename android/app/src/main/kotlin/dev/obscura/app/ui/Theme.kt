package dev.obscura.app.ui

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Dark and gold, matching the web console so the two read as one product.
 *
 * Explicitly dark, not `isSystemInDarkTheme()`-conditional, for two reasons — one cosmetic, one
 * not. The launch theme in themes.xml paints a dark window, so a light Compose scheme would flash
 * dark-then-light on every start; and the status bar is configured for light-on-dark icons, which
 * on a light background renders the clock and battery nearly invisible. That second one is the bug
 * the first emulator run exposed: `MaterialTheme {}` with no arguments defaults to *light*,
 * regardless of what the window underneath it is doing.
 *
 * Gold is the app's only accent, and it is rationed. It marks the thing you can act on, so a screen
 * showing two gold elements is telling you there are two answers to "what now". Adding a second
 * accent colour would cost exactly that.
 */
object Gold {
    val bright = Color(0xFFF5D181)
    val pale = Color(0xFFFBEEC9)
    val primary = Color(0xFFE3B23C)
    val deep = Color(0xFFB8892A)
    val shadow = Color(0xFF6B4D13)
    /** For fills behind gold text — 12% of the accent over the surface. */
    val veil = Color(0x1FE3B23C)
}

object Ink {
    val n950 = Color(0xFF07070A)
    val n900 = Color(0xFF0B0B0F)
    val n850 = Color(0xFF101016)
    val n800 = Color(0xFF15151D)
    val n750 = Color(0xFF1B1B25)
    val line = Color(0xFF2A2A36)
}

private val ObscuraColors = darkColorScheme(
    primary = Gold.primary,
    onPrimary = Color(0xFF1A1305),
    primaryContainer = Color(0xFF2A2110),
    onPrimaryContainer = Gold.pale,
    secondary = Gold.deep,
    onSecondary = Color(0xFF1A1305),
    secondaryContainer = Color(0xFF241D0E),
    onSecondaryContainer = Gold.bright,
    tertiary = Color(0xFF86C98D),
    onTertiary = Color(0xFF07070A),
    background = Ink.n950,
    onBackground = Color(0xFFF4EFE4),
    surface = Ink.n800,
    onSurface = Color(0xFFF4EFE4),
    surfaceVariant = Ink.n750,
    onSurfaceVariant = Color(0xFFB6AE9C),
    surfaceContainer = Ink.n850,
    surfaceContainerHigh = Ink.n750,
    outline = Ink.line,
    outlineVariant = Color(0xFF1E1E28),
    error = Color(0xFFE56B73),
    onError = Color(0xFF07070A),
    errorContainer = Color(0xFF3A1F27),
    onErrorContainer = Color(0xFFFFD9DF),
    scrim = Color(0xCC000000),
    // Snackbars use the *inverse* roles, and Material's dark defaults make those light — so every
    // message came up as a white slab across the bottom of a black-and-gold app. Found by looking
    // at a screenshot; nothing about it fails a build.
    inverseSurface = Ink.n750,
    inverseOnSurface = Color(0xFFF4EFE4),
    inversePrimary = Gold.primary,
)

/** Status colours used by the backup screen. Not part of the Material scheme, so named here. */
object ObscuraStatus {
    val good = Color(0xFF86C98D)
    val warn = Color(0xFFE0A54A)
    val bad = Color(0xFFE56B73)
    val muted = Color(0xFFB6AE9C)
}

/**
 * Typography.
 *
 * A serif display face for the wordmark and section titles, sans for everything else. The serif is
 * doing one job: it is the difference between "an app that stores files" and "a thing that holds
 * something valuable", and it costs nothing because it is a system family on every Android build.
 */
private val ObscuraType = Typography().let { base ->
    base.copy(
        displaySmall = base.displaySmall.copy(
            fontFamily = FontFamily.Serif,
            fontWeight = FontWeight.Medium,
            letterSpacing = 6.sp,
        ),
        headlineMedium = base.headlineMedium.copy(
            fontFamily = FontFamily.Serif,
            fontWeight = FontWeight.Medium,
            letterSpacing = 1.sp,
        ),
        headlineSmall = base.headlineSmall.copy(
            fontFamily = FontFamily.Serif,
            fontWeight = FontWeight.Medium,
        ),
        titleMedium = base.titleMedium.copy(fontWeight = FontWeight.SemiBold),
        labelLarge = base.labelLarge.copy(fontWeight = FontWeight.SemiBold, letterSpacing = 0.4.sp),
        labelSmall = base.labelSmall.copy(letterSpacing = 1.2.sp),
    )
}

/** Monospace, for anything the user might have to transcribe: phrases, codes, check values. */
val MonoStyle = TextStyle(fontFamily = FontFamily.Monospace, letterSpacing = 1.sp)

private val ObscuraShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(16.dp),
    large = RoundedCornerShape(22.dp),
    extraLarge = RoundedCornerShape(30.dp),
)

@Composable
fun ObscuraTheme(content: @Composable () -> Unit) {
    // `isSystemInDarkTheme` is read but deliberately not acted on — see the note above. Referencing
    // it here keeps the decision visible to the next person rather than looking like an oversight.
    @Suppress("UNUSED_VARIABLE")
    val systemDark = isSystemInDarkTheme()

    MaterialTheme(
        colorScheme = ObscuraColors,
        typography = ObscuraType,
        shapes = ObscuraShapes,
        content = content,
    )
}
