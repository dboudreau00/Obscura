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
    val search = icon("search", "M17 10a7 7 0 1 1-14 0a7 7 0 1 1 14 0 M15 15l6 6")
    val add = icon("add", "M12 4v16 M4 12h16")
    val next = icon("next", "M9 6l6 6-6 6")
    val back = icon("back", "M20 12H4 M11 5l-7 7 7 7")
    val more = icon("more", "M5 12h.1 M12 12h.1 M19 12h.1", 3.5f)
    val close = icon("close", "M6 6l12 12 M6 18L18 6")
    val out = icon("save", "M12 3v13 M7 11l5 5 5-5 M3 15v5h18v-5")
    val edit = icon("rename", "M4 16L17 3l4 4L8 20l-5 1z M14 6l4 4")
    val restore = icon("restore", "M4 5v6h6 M4.5 11a8 8 0 1 1 1.5 6")
    val warning = icon("warning", "M12 3L2 20h20z M12 10v4.5 M12 17.2h.1")
    val eye = icon("show", "M2 12q10-13 20 0q-10 13-20 0z M15 12a3 3 0 1 1-6 0a3 3 0 1 1 6 0")
    val eyeOff = icon("hide", "M2 12q10-13 20 0q-10 13-20 0z M4 20L20 4")

    private fun icon(name: String, drawing: String, width: Float = 1.7f): ImageVector =
        ImageVector.Builder(name, 24.dp, 24.dp, 24f, 24f).apply {
            addPath(
                addPathNodes(drawing),
                // The color comes from where it is used.
                stroke = SolidColor(Color.Black), strokeLineWidth = width, strokeLineCap = StrokeCap.Round, strokeLineJoin = StrokeJoin.Round,
            )
        }.build()
}
