package dev.obscura.app

import android.webkit.MimeTypeMap

/** What can be done with a file by its name. Its content says more, but reading it for every line of a list costs too much. */
enum class Kind {
    FOLDER, PICTURE, VIDEO, OTHER;

    companion object {
        fun typeOf(name: String): String =
            MimeTypeMap.getSingleton().getMimeTypeFromExtension(name.substringAfterLast('.', "").lowercase()) ?: "application/octet-stream"

        fun of(name: String): Kind = typeOf(name).let { type ->
            when {
                type.startsWith("image/") && type != "image/svg+xml" -> PICTURE
                type.startsWith("video/") || type.startsWith("audio/") -> VIDEO
                else -> OTHER
            }
        }
    }
}
