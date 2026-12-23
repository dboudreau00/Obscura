package dev.obscura.app.ui

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.activity.result.contract.ActivityResultContract

/** Ask the system where to put a new file. The type is known only when the file is, which the ready-made one does not allow. */
class CreateFile : ActivityResultContract<CreateFile.Wanted, Uri?>() {
    class Wanted(val name: String, val type: String)

    override fun createIntent(context: Context, input: Wanted): Intent = Intent(Intent.ACTION_CREATE_DOCUMENT)
        .addCategory(Intent.CATEGORY_OPENABLE)
        .setType(input.type)
        .putExtra(Intent.EXTRA_TITLE, input.name)

    override fun parseResult(resultCode: Int, intent: Intent?): Uri? = intent?.data?.takeIf { resultCode == Activity.RESULT_OK }
}
