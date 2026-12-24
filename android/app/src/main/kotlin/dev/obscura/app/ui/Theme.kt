package dev.obscura.app.ui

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

    /** What is written on gold. */
    val ink = Color(0xFF1A1102)
}

object Ink {
    val n950 = Color(0xFF07070A)
    val n850 = Color(0xFF101016)
    val n800 = Color(0xFF15151D)
    val n750 = Color(0xFF1B1B25)
    val n700 = Color(0xFF22222D)
    val line = Color(0xFF2A2A36)
    /** The rim of a panel. */
    val rim = Color(0xFF32323E)
    /** The rim of what can be touched or filled in. */
    val edge = Color(0xFF41414E)
    /** Where something is filled in. */
    val sunken = Color(0xFF09090E)
}

object Words {
    val main = Color(0xFFF4EFE4)
    /** 9:1 on a panel. There is no fainter one: what is worth writing is worth being read. */
    val quiet = Color(0xFFBBB5A9)
    val danger = Color(0xFFFF9297)
}

private val ObscuraColors = darkColorScheme(
    primary = Gold.bright,
    onPrimary = Gold.ink,
    primaryContainer = Color(0xFF2A2110),
    onPrimaryContainer = Gold.pale,
    secondary = Gold.deep,
    onSecondary = Gold.ink,
    secondaryContainer = Color(0xFF241D0E),
    onSecondaryContainer = Gold.bright,
    tertiary = Gold.bright,
    onTertiary = Gold.ink,
    background = Ink.n950,
    onBackground = Words.main,
    surface = Ink.n800,
    onSurface = Words.main,
    surfaceVariant = Ink.n750,
    onSurfaceVariant = Words.quiet,
    surfaceContainer = Ink.n750,
    surfaceContainerHigh = Ink.n750,
    outline = Ink.edge,
    outlineVariant = Ink.line,
    error = Words.danger,
    onError = Ink.n950,
    errorContainer = Color(0xFF3A1F27),
    onErrorContainer = Color(0xFFFFD9DF),
    scrim = Color(0xB8000000),
)

/** The faces of the system: serif for names and titles, its own for controls, and one of equal widths for what is copied. No font is shipped. */
private val ObscuraType = Typography().let { base ->
    fun serif(size: Int, line: Int, spacing: Double = 0.0) =
        TextStyle(fontFamily = FontFamily.Serif, fontWeight = FontWeight.Normal, fontSize = size.sp, lineHeight = line.sp, letterSpacing = spacing.sp)
    base.copy(
        // The name of a page, of a part of it, and of a file.
        headlineMedium = serif(32, 38, -0.6),
        headlineSmall = serif(24, 30, -0.4),
        titleLarge = serif(22, 28, -0.3),
        titleMedium = serif(17, 23),
        bodyLarge = base.bodyLarge.copy(fontSize = 16.sp, lineHeight = 23.sp, letterSpacing = 0.sp),
        bodyMedium = base.bodyMedium.copy(fontSize = 15.sp, lineHeight = 22.sp, letterSpacing = 0.sp),
        bodySmall = base.bodySmall.copy(fontSize = 14.sp, lineHeight = 20.sp, letterSpacing = 0.sp),
        labelLarge = base.labelLarge.copy(fontSize = 15.sp, lineHeight = 20.sp, fontWeight = FontWeight.SemiBold, letterSpacing = 0.sp),
        labelMedium = base.labelMedium.copy(fontSize = 13.sp, lineHeight = 17.sp, letterSpacing = 0.sp),
    )
}

/** One width for every letter, for anything someone has to copy: phrases, codes, check values. */
val MonoStyle = TextStyle(fontFamily = FontFamily.Monospace, letterSpacing = 0.5.sp)

private val ObscuraShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(12.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(14.dp),
    extraLarge = RoundedCornerShape(26.dp),
)

@Composable
fun ObscuraTheme(content: @Composable () -> Unit) {
    MaterialTheme(colorScheme = ObscuraColors, typography = ObscuraType, shapes = ObscuraShapes, content = content)
}
