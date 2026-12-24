package dev.obscura.app.ui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Environment
import android.provider.DocumentsContract
import androidx.activity.result.contract.ActivityResultContract
import androidx.activity.result.contract.ActivityResultContracts

/** Ask the system where to put a new file. The type is known only when the file is, which the ready-made one does not allow. */
class CreateFile : ActivityResultContract<CreateFile.Wanted, Uri?>() {
    class Wanted(val name: String, val type: String)

    override fun createIntent(context: Context, input: Wanted): Intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(input.type)
        .putExtra(Intent.EXTRA_TITLE, input.name)

    override fun parseResult(resultCode: Int, intent: Intent?): Uri? = intent?.data?.takeIf { resultCode == Activity.RESULT_OK }
}

/**
 * The system's dialog for choosing a folder. It opens in Documents.
 *
 * Android 8 and 9 hide the phone's own storage in it and begin with an empty page, unless they are asked not to. The name
 * of that wish changed on the way from one to the other.
 */
class PickFolder : ActivityResultContracts.OpenDocumentTree() {
    override fun createIntent(context: Context, input: Uri?): Intent =
        super.createIntent(context, input ?: DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:${Environment.DIRECTORY_DOCUMENTS}"))
            .putExtra("android.content.extra.SHOW_ADVANCED", true)
            .putExtra("android.provider.extra.SHOW_ADVANCED", true)
}
