package dev.obscura.app

import android.os.Bundle
import android.view.WindowManager
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import dev.obscura.app.ui.ObscuraApp
import dev.obscura.app.ui.ObscuraTheme

/** The one activity. What it shows is in [ObscuraApp], and everything that has to outlive it in [AppModel]. */
class MainActivity : ComponentActivity() {
    private val model get() = (application as ObscuraApplication).model

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)

        // Keeps vault contents out of screenshots and the recent-apps thumbnail. Cheap, and its absence quietly undoes
        // an encrypted vault. Pictures of the interface need a scratch build without this line, never a committed one.
        window.setFlags(WindowManager.LayoutParams.FLAG_SECURE, WindowManager.LayoutParams.FLAG_SECURE)

        setContent { ObscuraTheme { ObscuraApp(model) } }
    }

    override fun onStart() {
        super.onStart()
        model.cameToFront()
    }

    override fun onUserInteraction() {
        super.onUserInteraction()
        model.repository.touch()
    }
}
