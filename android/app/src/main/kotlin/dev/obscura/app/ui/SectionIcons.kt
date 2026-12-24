package dev.obscura.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/** The four sections, drawn with the same round line as the shackle of the lock. */
object SectionIcons {
    val files = icon("files", "M3.5 8a2 2 0 0 1 2-2h3.8l2.2 2.4h7a2 2 0 0 1 2 2v7.1a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z")
    val backup = icon("backup", "M12 4v10", "M8 10.4l4 4 4-4", "M4.5 15.5v2.5a2 2 0 0 0 2 2h11a2 2 0 0 0 2-2v-2.5")
    val trash = icon("trash", "M4.5 7h15", "M9.5 7V4.8h5V7", "M6.5 7l.8 11.2a1.8 1.8 0 0 0 1.8 1.6h5.8a1.8 1.8 0 0 0 1.8-1.6L17.5 7", "M10.3 11v5", "M13.7 11v5")
    val settings = icon("settings", "M4 8h7.5", "M16.5 8H20", "M4 16h3.5", "M12.5 16H20", "M16.5 8a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z", "M12.5 16a2.5 2.5 0 1 1-5 0a2.5 2.5 0 1 1 5 0z")

    private fun icon(name: String, vararg lines: String): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            for (line in lines) {
                addPath(
                    addPathNodes(line),
                    // The color comes from where it is used.
                    stroke = SolidColor(Color.Black), strokeLineWidth = 1.8f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round,
                )
            }
        }.build()
}
