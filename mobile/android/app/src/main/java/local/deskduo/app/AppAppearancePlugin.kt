package local.deskduo.app

import android.content.Context
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

@CapacitorPlugin(name = "AppAppearance")
class AppAppearancePlugin : Plugin() {
    @PluginMethod
    fun set(call: PluginCall) {
        val mode = call.getString("mode")
        val dark = call.getBoolean("dark") ?: return call.reject("Missing appearance")
        if (mode != "light" && mode != "dark" && mode != "system") return call.reject("Invalid theme")
        val host = activity as? MainActivity ?: return call.reject("Activity unavailable")
        host.runOnUiThread {
            if (host.isDestroyed || host.isFinishing) return@runOnUiThread call.reject("Activity closed")
            host.getSharedPreferences(MainActivity.APPEARANCE_PREFS, Context.MODE_PRIVATE)
                .edit().putString("mode", mode).apply()
            host.applyAppearance(dark)
            call.resolve()
        }
    }
}
