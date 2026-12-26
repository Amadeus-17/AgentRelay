package local.deskduo.app

import android.app.Activity
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Build
import android.view.View
import android.view.WindowManager
import androidx.core.view.WindowCompat
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Syncs Android system status/navigation bar colors, contrast icons, and edge-to-edge
 * window backdrop with the active AgentRelay web theme (Dark/Light + 5 Accent presets).
 */
@CapacitorPlugin(name = "SystemAppearance")
class SystemAppearancePlugin : Plugin() {
    @PluginMethod
    fun setAppearance(call: PluginCall) {
        val light = call.getBoolean("light") ?: false
        val statusColor = parseHexColor(call.getString("statusBarColor"))
            ?: if (light) DEFAULT_LIGHT_TOP else DEFAULT_DARK_TOP
        val navColor = parseHexColor(call.getString("navigationBarColor"))
            ?: if (light) DEFAULT_LIGHT_BOTTOM else DEFAULT_DARK_BOTTOM
        val host = activity
        if (host == null || host.isFinishing || host.isDestroyed) {
            call.resolve()
            return
        }
        host.runOnUiThread {
            if (!host.isFinishing && !host.isDestroyed) {
                apply(host, light, statusColor, navColor)
                bridge?.webView?.setBackgroundColor(statusColor)
            }
            call.resolve()
        }
    }

    companion object {
        const val DEFAULT_DARK_TOP: Int = 0xFF1E222A.toInt()
        const val DEFAULT_DARK_BOTTOM: Int = 0xFF1A1C22.toInt()
        const val DEFAULT_LIGHT_TOP: Int = 0xFFEBF1FE.toInt()
        const val DEFAULT_LIGHT_BOTTOM: Int = 0xFFF5F8FD.toInt()

        private val HEX_COLOR = Regex("^#[0-9a-fA-F]{6}$")

        internal fun parseHexColor(value: String?): Int? {
            val trimmed = value?.trim() ?: return null
            if (!HEX_COLOR.matches(trimmed)) return null
            return runCatching { Color.parseColor(trimmed) }.getOrNull()
        }

        @JvmStatic
        @Suppress("DEPRECATION")
        fun apply(activity: Activity, light: Boolean, statusBarColor: Int, navigationBarColor: Int) {
            val window = activity.window ?: return
            window.addFlags(WindowManager.LayoutParams.FLAG_DRAWS_SYSTEM_BAR_BACKGROUNDS)
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_STATUS)
            window.clearFlags(WindowManager.LayoutParams.FLAG_TRANSLUCENT_NAVIGATION)
            window.statusBarColor = statusBarColor
            window.navigationBarColor = navigationBarColor
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                window.isNavigationBarContrastEnforced = false
            }
            val decor = window.decorView
            decor.background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(statusBarColor, navigationBarColor),
            )
            val rootContent = activity.findViewById<View>(android.R.id.content)
            rootContent?.background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(statusBarColor, navigationBarColor),
            )
            val controller = WindowCompat.getInsetsController(window, decor)
            controller.isAppearanceLightStatusBars = light
            controller.isAppearanceLightNavigationBars = light
        }
    }
}
