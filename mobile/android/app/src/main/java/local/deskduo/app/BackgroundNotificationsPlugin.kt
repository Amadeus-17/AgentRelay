package local.deskduo.app

import android.Manifest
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
        val session = runCatching { sessions.session() }.getOrNull()
        val reply = JSObject()
        if (target != null && session != null && target.gateway == session.origin) {
            val targetJson = JSObject()
                .put("gateway", displayedGateway(session))
                .put("provider", target.provider)
                .put("conversationId", target.conversationId)
            target.scope?.let { targetJson.put("scope", it) }
            reply.put("target", targetJson)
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
    fun setPersistentConnection(call: PluginCall) {
        val enabled = call.getBoolean("enabled") ?: return call.reject("缺少后台连接开关值。")
        BackgroundMonitor.setPersistentConnection(context, enabled)
        call.resolve(state())
    }

    @PluginMethod
    fun requestNotificationPermission(call: PluginCall) {
        if (Build.VERSION.SDK_INT < 33 || getPermissionState("notifications") == PermissionState.GRANTED) {
            reevaluateAfterPermission()
            call.resolve(state())
        } else {
            requestPermissionForAlias("notifications", call, "notificationPermissionResult")
        }
    }

    @PermissionCallback
    private fun notificationPermissionResult(call: PluginCall) {
        reevaluateAfterPermission()
        call.resolve(state())
    }

    private fun reevaluateAfterPermission() {
        BackgroundMonitor.reevaluate(context, allowStart = BackgroundMonitor.foreground && BackgroundMonitor.persistentConnection(context))
    }

    private fun state(): JSObject {
        val (active, approvals) = BackgroundMonitor.counts()
        val permission = if (BackgroundMonitor.hasPermission(context)) "granted"
            else if (Build.VERSION.SDK_INT < 33) "denied"
            else when (getPermissionState("notifications")) {
                PermissionState.PROMPT -> "prompt"
                else -> "denied"
            }
        return JSObject().apply {
            put("enabled", BackgroundMonitor.enabled(context))
            put("persistentConnection", BackgroundMonitor.persistentConnection(context))
            put("permission", permission)
            put("running", BackgroundMonitor.running)
            put("connected", BackgroundMonitor.serviceConnected())
            put("linkState", BackgroundMonitor.link.wire)
            put("pausedReason", BackgroundMonitor.pausedReason(context))
            put("activeTasks", active)
            put("pendingApprovals", approvals)
        }
    }
}
