import Capacitor
import UIKit
import WebKit

/// Custom Capacitor bridge view controller hosting the AgentRelay web shell,
/// edge-to-edge adaptive theme backdrop, and all native Capacitor plugins.
final class AgentRelayViewController: CAPBridgeViewController {
    static weak var shared: AgentRelayViewController?

    private static let defaultDarkTop = UIColor(red: 0x1E / 255.0, green: 0x22 / 255.0, blue: 0x2A / 255.0, alpha: 1.0)
    private static let defaultDarkBottom = UIColor(red: 0x1A / 255.0, green: 0x1C / 255.0, blue: 0x22 / 255.0, alpha: 1.0)
    private static let defaultLightTop = UIColor(red: 0xEB / 255.0, green: 0xF1 / 255.0, blue: 0xFE / 255.0, alpha: 1.0)
    private static let defaultLightBottom = UIColor(red: 0xF5 / 255.0, green: 0xF8 / 255.0, blue: 0xFD / 255.0, alpha: 1.0)

    private let backdropGradientLayer: CAGradientLayer = {
        let layer = CAGradientLayer()
        layer.startPoint = CGPoint(x: 0.5, y: 0.0)
        layer.endPoint = CGPoint(x: 0.5, y: 1.0)
        layer.locations = [0.0, 1.0]
        return layer
    }()

    private var isLightAppearance = false

    override var preferredStatusBarStyle: UIStatusBarStyle {
        isLightAppearance ? .darkContent : .lightContent
    }

    override var preferredStatusBarUpdateAnimation: UIStatusBarAnimation {
        .fade
    }

    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        AgentRelayViewController.shared = self

        if let webView = webView {
            webView.isOpaque = false
            webView.scrollView.contentInsetAdjustmentBehavior = .never
            webView.scrollView.bounces = false
            webView.scrollView.backgroundColor = .clear
            webView.allowsBackForwardNavigationGestures = false
        }

        if backdropGradientLayer.superlayer == nil {
            backdropGradientLayer.frame = view.bounds
            view.layer.insertSublayer(backdropGradientLayer, at: 0)
        }

        applySystemAppearance(mode: "dark", topColorHex: nil, bottomColorHex: nil)

        bridge?.registerPluginInstance(GatewayClientPlugin())
        bridge?.registerPluginInstance(RelayButlerPlugin())
        bridge?.registerPluginInstance(BackgroundNotificationsPlugin())
        bridge?.registerPluginInstance(RelayClipboardPlugin())
        bridge?.registerPluginInstance(SystemAppearancePlugin())
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        backdropGradientLayer.frame = view.bounds
        CATransaction.commit()
    }

    func applySystemAppearance(mode: String, topColorHex: String?, bottomColorHex: String?) {
        let applyBlock = { [weak self] in
            guard let self else { return }
            let light = mode.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "light"
            self.isLightAppearance = light
            self.statusBarStyle = light ? .darkContent : .lightContent

            let fallbackTop = light ? Self.defaultLightTop : Self.defaultDarkTop
            let fallbackBottom = light ? Self.defaultLightBottom : Self.defaultDarkBottom
            let topColor = Self.parseHexColor(topColorHex) ?? fallbackTop
            let bottomColor = Self.parseHexColor(bottomColorHex) ?? fallbackBottom

            CATransaction.begin()
            CATransaction.setDisableActions(true)
            self.backdropGradientLayer.frame = self.view.bounds
            self.backdropGradientLayer.colors = [topColor.cgColor, bottomColor.cgColor]
            CATransaction.commit()

            self.view.backgroundColor = topColor
            self.webView?.backgroundColor = topColor
            self.webView?.scrollView.backgroundColor = .clear
            self.view.window?.backgroundColor = topColor
            self.overrideUserInterfaceStyle = light ? .light : .dark

            self.setNeedsStatusBarAppearanceUpdate()
        }

        if Thread.isMainThread {
            applyBlock()
        } else {
            DispatchQueue.main.async(execute: applyBlock)
        }
    }

    private static func parseHexColor(_ raw: String?) -> UIColor? {
        guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
              trimmed.count == 7,
              trimmed.first == "#" else {
            return nil
        }
        let hexPart = trimmed.dropFirst()
        guard hexPart.allSatisfy({ $0.isHexDigit }),
              let rgb = UInt32(hexPart, radix: 16) else {
            return nil
        }
        let r = CGFloat((rgb >> 16) & 0xFF) / 255.0
        let g = CGFloat((rgb >> 8) & 0xFF) / 255.0
        let b = CGFloat(rgb & 0xFF) / 255.0
        return UIColor(red: r, green: g, blue: b, alpha: 1.0)
    }
}
