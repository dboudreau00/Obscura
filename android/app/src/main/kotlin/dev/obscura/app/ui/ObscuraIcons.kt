package dev.obscura.app.ui

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.graphics.vector.addPathNodes
import androidx.compose.ui.unit.dp

/** Line drawings on a field of 24 by 24, with the same round line as the shackle of the lock. The same ones as in the desktop app. */
object ObscuraIcons {
    val files = icon("files", "M3 3h7v7H3z M14 3h7v7h-7z M3 14h7v7H3z M14 14h7v7h-7z")
    val backup = icon("backup", "M4 5v6h6 M4.5 11a8 8 0 1 1 1.5 6 M12 8v5l3.5 2")
    val trash = icon("trash", "M3 6h18 M9 6V3h6v3 M5 6l1 15h12l1-15 M10 10v7 M14 10v7")
    val settings = icon("settings", "M4 7h4 M12 7h8 M4 17h8 M16 17h4 M12 7a2 2 0 1 1-4 0a2 2 0 1 1 4 0 M16 17a2 2 0 1 1-4 0a2 2 0 1 1 4 0")
    val photo = icon("photo", "M3 4h18v16H3z M3 17l6-6 5 5 3-3 4 4 M16 8h1v1h-1z")
    val video = icon("video", "M3 5h18v14H3z M10 9l5 3-5 3z")
    val document = icon("document", "M5 2h9l5 5v15H5z M14 2v6h5 M9 12h6 M9 16h6")
    val folder = icon("folder", "M2 6q0-2 2-2h5l3 3h8q2 0 2 2v9q0 2-2 2H4q-2 0-2-2z")
    val check = icon("check", "M4 12l5 5L20 6")

    private fun icon(name: String, drawing: String): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            addPath(
                addPathNodes(drawing),
                // The color comes from where it is used.
                stroke = SolidColor(Color.Black), strokeLineWidth = 1.7f, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round,
            )
        }.build()
}
