import Capacitor
import Foundation

/// Syncs iOS status bar contrast style and edge-to-edge backdrop gradient
/// with the active AgentRelay web theme (Dark/Light + Accent presets).
@objc(SystemAppearancePlugin)
public final class SystemAppearancePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "SystemAppearancePlugin"
    public let jsName = "SystemAppearance"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "setAppearance", returnType: CAPPluginReturnPromise),
    ]

    @objc func setAppearance(_ call: CAPPluginCall) {
        let mode: String
        if let explicitMode = call.getString("mode")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           explicitMode == "light" || explicitMode == "dark" {
            mode = explicitMode
        } else {
            let isLight = call.getBool("light") ?? false
            mode = isLight ? "light" : "dark"
        }

        let topColorHex = call.getString("statusBarColor")
            ?? call.getString("topColor")
            ?? call.getString("topColorHex")
        let bottomColorHex = call.getString("navigationBarColor")
            ?? call.getString("bottomColor")
            ?? call.getString("bottomColorHex")

        DispatchQueue.main.async {
            AgentRelayViewController.shared?.applySystemAppearance(
                mode: mode,
                topColorHex: topColorHex,
                bottomColorHex: bottomColorHex
            )
            call.resolve()
        }
    }
}
