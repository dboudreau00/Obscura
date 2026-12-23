package dev.obscura.app

import android.system.ErrnoException
import android.system.OsConstants
import dev.obscura.crypto.ObscuraException
import java.io.FileNotFoundException
import java.io.IOException
import kotlin.coroutines.cancellation.CancellationException

/** For a step whose failure changes nothing that anyone needs to hear about. Each use says why that is so. */
inline fun quietly(act: () -> Unit) {
    try {
        act()
    } catch (error: Exception) {
        if (error is CancellationException) throw error
    }
}

/** Turns an error into a sentence that says what happened and what to do. */
fun explain(error: Throwable): String = when {
    // The core writes its messages for people already.
    error is ObscuraException -> error.message.orEmpty()
    generateSequence(error) { it.cause }.any { it is ErrnoException && it.errno == OsConstants.ENOSPC } ->
        "The storage is full. Free up space and try again."
    error is FileNotFoundException -> "It is not there any more. It may have been moved or deleted."
    error is SecurityException -> "Android does not let Obscura do that. Choose the place again."
    error is IOException -> "The storage reported a problem: ${error.message}"
    else -> "Something went wrong: ${error.message ?: error.javaClass.simpleName}"
}
