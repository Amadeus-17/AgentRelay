package local.deskduo.app

import android.content.ClipData
import android.content.ClipboardManager
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/** Write only. The operating system owns the resulting plain-text clip. */
@CapacitorPlugin(name = "RelayClipboard")
class RelayClipboard : Plugin() {
    @PluginMethod
    fun write(call: PluginCall) {
        val text = call.getString("text")
        if (text.isNullOrEmpty()) return call.reject("没有可复制的内容")
        try {
            val clipboard = context.getSystemService(ClipboardManager::class.java)
                ?: return call.reject("剪贴板不可用")
            clipboard.setPrimaryClip(ClipData.newPlainText("AgentRelay", text))
            call.resolve()
        } catch (_: Exception) {
            call.reject("复制失败")
        }
    }
}
