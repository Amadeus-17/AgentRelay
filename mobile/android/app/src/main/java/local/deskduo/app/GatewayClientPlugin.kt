package local.deskduo.app

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin

/**
 * Thin Capacitor bridge delegating all networking, WebSocket lifecycle, and provider RPCs
 * to the process-wide GatewayConnectionEngine singleton.
 */
@CapacitorPlugin(name = "GatewayClient")
class GatewayClientPlugin : Plugin() {
    private val engine by lazy { GatewayConnectionEngine.get(context.applicationContext) }
    private val foregroundBridge = object : GatewayConnectionEngine.ForegroundBridge {
        override fun onConnectionState(state: JSObject) {
            notifyListeners("connection", state)
        }

        override fun onRouteChanged(payload: JSObject) {
            notifyListeners("routeChanged", payload)
        }

        override fun onChatFrame(frame: String) {
            notifyListeners("chatFrame", JSObject().put("frame", frame))
        }
    }

    override fun load() {
        engine.attachForeground(foregroundBridge)
    }

    override fun handleOnResume() {
        engine.onActivityResume()
    }

    override fun handleOnPause() {
        engine.onActivityPause()
    }

    override fun handleOnDestroy() {
        engine.detachForeground(foregroundBridge)
    }

    @PluginMethod
    fun networkDiagnostics(call: PluginCall) = engine.networkDiagnostics(call)

    @PluginMethod
    fun pair(call: PluginCall) = engine.pair(call)

    @PluginMethod
    fun restorePairing(call: PluginCall) = engine.restorePairing(call)

    @PluginMethod
    fun connect(call: PluginCall) = engine.connect(call)

    @PluginMethod
    fun probeLanAddress(call: PluginCall) = engine.probeLanAddress(call)

    @PluginMethod
    fun resumeConnection(call: PluginCall) = engine.resumeConnection(call)

    @PluginMethod
    fun disconnect(call: PluginCall) = engine.disconnect(call)

    @PluginMethod
    fun setVisibleThread(call: PluginCall) = engine.setVisibleThread(call)

    @PluginMethod
    fun getAntigravityStatus(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.STATUS)

    @PluginMethod
    fun listAntigravityProjects(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.PROJECTS)

    @PluginMethod
    fun createAntigravityConversation(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.CREATE)

    @PluginMethod
    fun listAntigravityConversations(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.LIST)

    @PluginMethod
    fun readAntigravityMessages(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.HISTORY)

    @PluginMethod
    fun readAntigravityUsage(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.USAGE)

    @PluginMethod
    fun readAntigravityQuota(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.QUOTA)

    @PluginMethod
    fun getAntigravityControl(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.CONTROL)

    @PluginMethod
    fun submitAntigravityControl(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.CONTROL_SUBMIT)

    @PluginMethod
    fun getAntigravityControlOperation(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.CONTROL_OPERATION)

    @PluginMethod
    fun sendAntigravityMessage(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.SEND)

    @PluginMethod
    fun uploadAntigravityImage(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.UPLOAD_IMAGE)

    @PluginMethod
    fun stopAntigravityNext(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.STOP_NEXT)

    @PluginMethod
    fun getAntigravityOperation(call: PluginCall) = engine.antigravityCall(call, AntigravityAction.OPERATION)

    @PluginMethod
    fun getClaudeStatus(call: PluginCall) = engine.claudeCall(call, ClaudeAction.STATUS)

    @PluginMethod
    fun listClaudeModels(call: PluginCall) = engine.claudeCall(call, ClaudeAction.MODELS)

    @PluginMethod
    fun listClaudeProjects(call: PluginCall) = engine.claudeCall(call, ClaudeAction.PROJECTS)

    @PluginMethod
    fun listClaudeConversations(call: PluginCall) = engine.claudeCall(call, ClaudeAction.LIST)

    @PluginMethod
    fun readClaudeMessages(call: PluginCall) = engine.claudeCall(call, ClaudeAction.HISTORY)

    @PluginMethod
    fun getClaudeFile(call: PluginCall) = engine.claudeCall(call, ClaudeAction.FILE)

    @PluginMethod
    fun createClaudeConversation(call: PluginCall) = engine.claudeCall(call, ClaudeAction.CREATE)

    @PluginMethod
    fun sendClaudeMessage(call: PluginCall) = engine.claudeCall(call, ClaudeAction.SEND)

    @PluginMethod
    fun stopClaudeConversation(call: PluginCall) = engine.claudeCall(call, ClaudeAction.STOP)

    @PluginMethod
    fun releaseClaudeConversation(call: PluginCall) = engine.claudeCall(call, ClaudeAction.RELEASE)

    @PluginMethod
    fun respondClaudeRequest(call: PluginCall) = engine.claudeCall(call, ClaudeAction.RESPOND)

    @PluginMethod
    fun getClaudeOperation(call: PluginCall) = engine.claudeCall(call, ClaudeAction.OPERATION)

    @PluginMethod
    fun readLocalUsage(call: PluginCall) = engine.readLocalUsage(call)

    @PluginMethod
    fun listThreads(call: PluginCall) = engine.listThreads(call)

    @PluginMethod
    fun readHistory(call: PluginCall) = engine.readHistory(call)

    @PluginMethod
    fun readHistoryItem(call: PluginCall) = engine.readHistoryItem(call)

    @PluginMethod
    fun readHistoryImage(call: PluginCall) = engine.readHistoryMedia(call, HistoryMedia.IMAGE)

    @PluginMethod
    fun readHistoryDocument(call: PluginCall) = engine.readHistoryMedia(call, HistoryMedia.DOCUMENT)

    @PluginMethod
    fun listCodexModels(call: PluginCall) = engine.listCodexModels(call)

    @PluginMethod
    fun readCodexModelDefaults(call: PluginCall) = engine.readCodexModelDefaults(call)

    @PluginMethod
    fun sendChatFrame(call: PluginCall) = engine.sendChatFrame(call)

    @PluginMethod
    fun forget(call: PluginCall) = engine.forget(call)
}
