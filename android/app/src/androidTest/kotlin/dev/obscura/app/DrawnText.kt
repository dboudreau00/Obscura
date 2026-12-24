package dev.obscura.app

import android.app.Activity
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.inspector.WindowInspector
import androidx.compose.ui.node.RootForTest
import androidx.compose.ui.semantics.SemanticsActions
import androidx.compose.ui.semantics.SemanticsNode
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.semantics.getAllSemanticsNodes
import androidx.compose.ui.semantics.getOrNull
import androidx.compose.ui.text.TextLayoutResult
import androidx.compose.ui.text.style.TextOverflow
import androidx.test.platform.app.InstrumentationRegistry

/**
 * A text as it is drawn, asked itself.
 *
 * What a screen reader and the other tests see is the whole text, also where half of it has no room on the screen.
 */
class DrawnText(private val node: SemanticsNode, val layout: TextLayoutResult) {
    val text get() = layout.layoutInput.text.text
    val top get() = node.positionInRoot.y

    /** Letters are missing, and there are no dots that say so. */
    val isCut: Boolean
        get() {
            val isMarked = layout.layoutInput.overflow.let { it == TextOverflow.Ellipsis || it == TextOverflow.MiddleEllipsis || it == TextOverflow.StartEllipsis }
            // Not `hasVisualOverflow`: it compares with the room there was, and most texts take less.
            val room = layout.size
            val isOver = layout.multiParagraph.didExceedMaxLines || layout.multiParagraph.height > room.height + 1 ||
                (0 until layout.lineCount).any { layout.getLineRight(it) - layout.getLineLeft(it) > room.width + 1 }
            // Whatever is scrolled out of the page has no size there.
            val shown = node.boundsInRoot
            val isBeside = shown.height > 0 && shown.width + 1 < node.size.width
            return isOver && !isMarked || isBeside
        }

    override fun toString() = "\"$text\" in ${layout.lineCount} lines of ${layout.layoutInput.style.fontSize}, ${layout.size} of ${layout.layoutInput.constraints.maxWidth}"

    companion object {
        /** Everything written on the page, and in a question over it. */
        fun all(activity: Activity): List<DrawnText> {
            val found = mutableListOf<DrawnText>()
            InstrumentationRegistry.getInstrumentation().runOnMainSync {
                val windows = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) WindowInspector.getGlobalWindowViews() else listOf(activity.window.decorView)
                for (root in windows.flatMap(::roots)) {
                    for (node in root.semanticsOwner.getAllSemanticsNodes(mergingEnabled = false)) {
                        if (SemanticsProperties.Text !in node.config && SemanticsProperties.EditableText !in node.config) continue
                        val layouts = mutableListOf<TextLayoutResult>()
                        node.config.getOrNull(SemanticsActions.GetTextLayoutResult)?.action?.invoke(layouts)
                        layouts.mapTo(found) { DrawnText(node, it) }
                    }
                }
            }
            return found
        }

        /** Do what a tap on this text does. */
        fun tap(activity: Activity, text: String) = InstrumentationRegistry.getInstrumentation().runOnMainSync {
            val nodes = roots(activity.window.decorView).flatMap { it.semanticsOwner.getAllSemanticsNodes(mergingEnabled = true) }
            val node = nodes.first { node -> node.config.getOrNull(SemanticsProperties.Text).orEmpty().any { it.text == text } && SemanticsActions.OnClick in node.config }
            node.config[SemanticsActions.OnClick].action?.invoke()
        }

        private fun roots(view: View): List<RootForTest> =
            (if (view is RootForTest) listOf(view) else emptyList()) + ((view as? ViewGroup)?.let { group -> (0 until group.childCount).flatMap { roots(group.getChildAt(it)) } } ?: emptyList())
    }
}
