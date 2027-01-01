package local.deskduo.app

import android.Manifest
import android.content.Intent
import android.net.Uri
import android.os.PowerManager
import android.provider.Settings
import android.os.Build
import com.getcapacitor.JSObject
import com.getcapacitor.PermissionState
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.getcapacitor.annotation.Permission
import com.getcapacitor.annotation.PermissionCallback

@CapacitorPlugin(
    name = "BackgroundNotifications",
    permissions = [Permission(strings = [Manifest.permission.POST_NOTIFICATIONS], alias = "notifications")],
)
class BackgroundNotificationsPlugin : Plugin() {
    private val listener: () -> Unit = { notifyListeners("stateChanged", state()) }
    private val targetAvailable: () -> Unit = { notifyListeners("notificationTarget", JSObject()) }
    private val sessions by lazy { SecureTokenStore(context.applicationContext) }

    override fun load() {
        TaskNotifications.registerChannels(context)
        BackgroundMonitor.listen(listener)
        NotificationTargets.listen(targetAvailable)
    }

    override fun handleOnDestroy() {
        BackgroundMonitor.unlisten(listener)
        NotificationTargets.unlisten(targetAvailable)
    }

    @PluginMethod
    fun getState(call: PluginCall) = call.resolve(state())

    @PluginMethod
    fun consumeNotificationTarget(call: PluginCall) {
        val target = NotificationTargets.consume()
        val session = runCatching { sessions.computers().singleOrNull {
            it.origin == target?.gateway && (target.computerId == null || it.computerId == target.computerId)
        } }.getOrNull()
        val reply = JSObject()
        if (target != null && session != null && target.isValid()) {
            reply.put("target", JSObject()
                .put("gateway", displayedGateway(session))
                .put("computerId", session.computerId)
                .put("provider", target.provider)
                .put("conversationId", target.conversationId))
        }
        call.resolve(reply)
    }

    @PluginMethod
    fun setEnabled(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: return call.reject("缺少后台开关值。")
        BackgroundMonitor.setEnabled(context, enabled)
        call.resolve(state())
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) {
            BackgroundMonitor.reevaluate(context)
            call.resolve(state())
        } else {
            requestPermissionForAlias("notifications", call, "notificationPermissionResult")
        }
    }

    @PermissionCallback
    private fun notificationPermissionResult(call: PluginCall) {
        BackgroundMonitor.reevaluate(context)
        call.resolve(state())
    }

    @PluginMethod
    fun requestIgnoreBatteryOptimization(call: PluginCall) {
        val intent = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
            Uri.parse("package:" + context.packageName))
        activity.runOnUiThread {
            if (!ignoresOptimization() && runCatching { activity.startActivity(intent) }.isFailure &&
                runCatching { activity.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS)) }.isFailure) {
                call.reject("请在系统设置中允许后台运行。")
            } else call.resolve(state())
        }
    }

    private fun ignoresOptimization() = context.getSystemService(PowerManager::class.java)
        .isIgnoringBatteryOptimizations(context.packageName)

    private fun state(): JSObject {
        val (active, approvals) = BackgroundMonitor.counts()
        val permission = if (BackgroundMonitor.hasPermission(context)) "granted"
            else if (Build.VERSION.SDK_INT < 33) "denied"
            else when (getPermissionState("notifications")) {
                PermissionState.PROMPT -> "prompt"
                else -> "denied"
            }
        return JSObject().apply {
            put("batteryOptimizationIgnored", ignoresOptimization())
            put("enabled", BackgroundMonitor.enabled(context))
            put("permission", permission)
            put("running", BackgroundMonitor.running)
            put("connected", BackgroundMonitor.connected)
            put("activeTasks", active)
            put("pendingApprovals", approvals)
        }
    }
}
