import Capacitor
import Foundation
import UIKit

/// Write-only clipboard bridge matching Android's RelayClipboard.
/// Never reads `UIPasteboard.general.string` to avoid exposing clipboard contents or triggering iOS paste banners.
@objc(RelayClipboardPlugin)
public final class RelayClipboardPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RelayClipboardPlugin"
    public let jsName = "RelayClipboard"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "write", returnType: CAPPluginReturnPromise),
    ]

    private static let maxTextUTF8Bytes = 2 * 1024 * 1024

    @objc func write(_ call: CAPPluginCall) {
        guard let text = call.getString("text"), !text.isEmpty else {
            call.reject("没有可复制的内容", "EMPTY_TEXT")
            return
        }
        guard text.utf8.count <= Self.maxTextUTF8Bytes else {
            call.reject("复制内容超过 2 MB 限制", "TEXT_TOO_LARGE")
            return
        }

        DispatchQueue.main.async {
            UIPasteboard.general.string = text
            call.resolve()
        }
    }
}
