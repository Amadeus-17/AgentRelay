import UIKit
import WebKit

/// Sandboxed read-only WKWebView preview for a paired desktop localhost page.
/// Never hosts Capacitor, never shares cookies/storage with the main WebView, and routes
/// every same-origin GET request exclusively through `GatewayConnectionEngine`.
final class ComputerPageViewController: UIViewController, WKNavigationDelegate, WKUIDelegate, WKURLSchemeHandler {
    private static let virtualScheme = "agentrelay-page"
    private static let urlValidationPattern = "^https?://(127\\.0\\.0\\.1|localhost|\\[::1\\]):[1-9]\\d{3,4}(/|[?#]|$)"
    private static let previewCSP =
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; " +
        "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
        "font-src 'self' data:; connect-src 'self'; worker-src 'none'; object-src 'none'; frame-src 'none'"

    private let gateway: String
    private let origin: String
    private let virtualHost: String
    private let entryURL: URL
    private let explicitTitle: String?

    private let toolbarView = UIView()
    private let toolbarSeparator = UIView()
    private let titleLabel = UILabel()
    private let reloadButton = UIButton(type: .system)
    private let closeButton = UIButton(type: .system)
    private let noticeLabel = UILabel()
    private var webView: WKWebView!

    private let taskLock = NSLock()
    private var activeTasks: [ObjectIdentifier: InFlightSchemeTask] = [:]
    private var isClosed = false
    private var hasMainFailure = false

    private final class InFlightSchemeTask {
        var stopped = false
        var networkTask: URLSessionTask?
    }

    init?(gateway: String, url: String, title: String? = nil) {
        guard !gateway.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              let parsed = Self.parseAndValidate(url: url) else {
            return nil
        }

        let vHost = "page-\(UUID().uuidString.lowercased()).invalid"
        var entryComponents = parsed.components
        entryComponents.scheme = Self.virtualScheme
        entryComponents.host = vHost
        entryComponents.port = nil
        entryComponents.user = nil
        entryComponents.password = nil
        if entryComponents.percentEncodedPath.isEmpty {
            entryComponents.percentEncodedPath = "/"
        }
        guard let builtEntryURL = entryComponents.url else {
            return nil
        }

        self.gateway = gateway
        self.origin = parsed.origin
        self.virtualHost = vHost
        self.entryURL = builtEntryURL
        let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.explicitTitle = trimmedTitle.isEmpty ? nil : trimmedTitle
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        setupWebView()
        setupUI()
        loadInitialOrReload()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed {
            shutdown()
        }
    }

    deinit {
        shutdown()
    }

    // MARK: - Strict URL Validation

    private struct ValidatedTarget {
        let origin: String
        let components: URLComponents
    }

    private static func parseAndValidate(url raw: String) -> ValidatedTarget? {
        guard raw.count <= 8192,
              !raw.contains("\\"),
              let regex = try? NSRegularExpression(pattern: urlValidationPattern) else {
            return nil
        }
        let fullRange = NSRange(raw.startIndex..<raw.endIndex, in: raw)
        guard regex.firstMatch(in: raw, options: [], range: fullRange) != nil else {
            return nil
        }
        guard let components = URLComponents(string: raw),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              (components.user ?? "").isEmpty,
              (components.password ?? "").isEmpty,
              let port = components.port,
              port >= 1024 && port <= 65535,
              let rawHost = components.host?.lowercased() else {
            return nil
        }

        let normalizedHost: String
        switch rawHost {
        case "127.0.0.1", "localhost":
            normalizedHost = rawHost
        case "::1", "[::1]":
            normalizedHost = "[::1]"
        default:
            return nil
        }

        let origin = "\(scheme)://\(normalizedHost):\(port)"
        return ValidatedTarget(origin: origin, components: components)
    }

    private func extractResourcePath(for request: URLRequest) -> String? {
        let method = (request.httpMethod ?? "GET").uppercased()
        guard method == "GET",
              let url = request.url else {
            return nil
        }
        let absolute = url.absoluteString
        guard absolute.count <= 8192,
              url.scheme?.lowercased() == Self.virtualScheme,
              url.host?.lowercased() == virtualHost,
              let components = URLComponents(url: url, resolvingAgainstBaseURL: false) else {
            return nil
        }
        let encodedPath = components.percentEncodedPath.isEmpty ? "/" : components.percentEncodedPath
        guard encodedPath.hasPrefix("/"), !encodedPath.hasPrefix("//") else {
            return nil
        }
        if let encodedQuery = components.percentEncodedQuery {
            return "\(encodedPath)?\(encodedQuery)"
        }
        return encodedPath
    }

    // MARK: - UI & WebView Setup

    private func setupWebView() {
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.setURLSchemeHandler(self, forURLScheme: Self.virtualScheme)
        configuration.defaultWebpagePreferences.allowsContentJavaScript = true
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        configuration.allowsInlineMediaPlayback = false

        let view = WKWebView(frame: .zero, configuration: configuration)
        view.translatesAutoresizingMaskIntoConstraints = false
        view.navigationDelegate = self
        view.uiDelegate = self
        view.allowsBackForwardNavigationGestures = false
        view.allowsLinkPreview = false
        view.backgroundColor = .systemBackground
        self.webView = view
    }

    private func setupUI() {
        toolbarView.translatesAutoresizingMaskIntoConstraints = false
        toolbarView.backgroundColor = .secondarySystemBackground
        view.addSubview(toolbarView)

        toolbarSeparator.translatesAutoresizingMaskIntoConstraints = false
        toolbarSeparator.backgroundColor = .separator
        toolbarView.addSubview(toolbarSeparator)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.text = explicitTitle ?? origin
        titleLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        titleLabel.textColor = .label
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        toolbarView.addSubview(titleLabel)

        reloadButton.translatesAutoresizingMaskIntoConstraints = false
        reloadButton.setImage(UIImage(systemName: "arrow.clockwise"), for: .normal)
        reloadButton.tintColor = .systemBlue
        reloadButton.accessibilityLabel = "刷新网页"
        reloadButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        reloadButton.addTarget(self, action: #selector(handleReloadTapped), for: .touchUpInside)
        toolbarView.addSubview(reloadButton)

        closeButton.translatesAutoresizingMaskIntoConstraints = false
        closeButton.setTitle("关闭", for: .normal)
        closeButton.setTitleColor(.systemBlue, for: .normal)
        closeButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        closeButton.accessibilityLabel = "关闭电脑网页预览"
        closeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        closeButton.addTarget(self, action: #selector(handleCloseTapped), for: .touchUpInside)
        toolbarView.addSubview(closeButton)

        noticeLabel.translatesAutoresizingMaskIntoConstraints = false
        noticeLabel.font = UIFont.systemFont(ofSize: 14, weight: .regular)
        noticeLabel.textColor = .label
        noticeLabel.backgroundColor = .secondarySystemBackground
        noticeLabel.numberOfLines = 0
        noticeLabel.textAlignment = .left
        noticeLabel.isHidden = true

        let noticeContainer = UIView()
        noticeContainer.translatesAutoresizingMaskIntoConstraints = false
        noticeContainer.backgroundColor = .secondarySystemBackground
        noticeContainer.addSubview(noticeLabel)

        let stack = UIStackView(arrangedSubviews: [noticeContainer, webView])
        stack.translatesAutoresizingMaskIntoConstraints = false
        stack.axis = .vertical
        stack.alignment = .fill
        stack.distribution = .fill
        view.addSubview(stack)

        NSLayoutConstraint.activate([
            toolbarView.topAnchor.constraint(equalTo: view.topAnchor),
            toolbarView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            toolbarView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            toolbarView.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 52),

            toolbarSeparator.leadingAnchor.constraint(equalTo: toolbarView.leadingAnchor),
            toolbarSeparator.trailingAnchor.constraint(equalTo: toolbarView.trailingAnchor),
            toolbarSeparator.bottomAnchor.constraint(equalTo: toolbarView.bottomAnchor),
            toolbarSeparator.heightAnchor.constraint(equalToConstant: 1.0 / UIScreen.main.scale),

            titleLabel.leadingAnchor.constraint(equalTo: toolbarView.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            titleLabel.centerYAnchor.constraint(equalTo: toolbarView.bottomAnchor, constant: -26),
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: reloadButton.leadingAnchor, constant: -10),

            reloadButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            reloadButton.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -12),
            reloadButton.widthAnchor.constraint(equalToConstant: 34),
            reloadButton.heightAnchor.constraint(equalToConstant: 34),

            closeButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            closeButton.trailingAnchor.constraint(equalTo: toolbarView.safeAreaLayoutGuide.trailingAnchor, constant: -14),

            stack.topAnchor.constraint(equalTo: toolbarView.bottomAnchor),
            stack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            stack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            stack.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            noticeLabel.topAnchor.constraint(equalTo: noticeContainer.topAnchor, constant: 10),
            noticeLabel.bottomAnchor.constraint(equalTo: noticeContainer.bottomAnchor, constant: -10),
            noticeLabel.leadingAnchor.constraint(equalTo: noticeContainer.leadingAnchor, constant: 16),
            noticeLabel.trailingAnchor.constraint(equalTo: noticeContainer.trailingAnchor, constant: -16),
        ])

        noticeContainer.isHidden = true
        self.noticeContainerView = noticeContainer
    }

    private var noticeContainerView: UIView?

    private func loadInitialOrReload() {
        guard !isClosed else { return }
        hasMainFailure = false
        webView.isHidden = false
        showNotice("正在通过已配对电脑打开网页…")

        if let currentURL = webView.url,
           extractResourcePath(for: URLRequest(url: currentURL)) != nil {
            webView.reload()
        } else {
            webView.load(URLRequest(url: entryURL))
        }
    }

    private func showNotice(_ text: String) {
        noticeLabel.text = text
        noticeLabel.isHidden = false
        noticeContainerView?.isHidden = false
    }

    private func hideNotice() {
        noticeLabel.isHidden = true
        noticeContainerView?.isHidden = true
    }

    private func reportProblem(status: Int, isMainFrame: Bool) {
        if hasMainFailure && !isMainFrame { return }
        if isMainFrame {
            hasMainFailure = true
            webView.isHidden = true
        }
        let message: String
        switch status {
        case 401:
            message = "电脑配对已失效，请重新连接后打开。"
        case 403:
            message = isMainFrame
                ? "电脑未允许此网页。请在电脑端打开 AgentRelay 的「手机网页预览」，添加可信地址后刷新。"
                : "部分资源未获电脑授权，请检查「手机网页预览」中的路径。"
        case 400:
            message = "该地址或端口不支持手机预览。"
        case 404:
            message = "电脑上找不到此页面或资源。"
        case 413:
            message = "网页资源超过 5 MB，无法预览。"
        case 415:
            message = "此资源类型暂不支持预览。"
        case 502:
            message = "电脑上的网页未启动或返回了不支持的响应，请检查后刷新。"
        case 504:
            message = "等待电脑网页超时，请刷新重试。"
        default:
            message = "无法读取电脑网页，请检查连接后刷新。"
        }
        showNotice(message)
    }

    // MARK: - WKURLSchemeHandler

    func webView(_ webView: WKWebView, start urlSchemeTask: WKURLSchemeTask) {
        let request = urlSchemeTask.request
        let requestURL = request.url ?? entryURL
        let taskKey = ObjectIdentifier(urlSchemeTask)

        guard !isClosed, let resourcePath = extractResourcePath(for: request) else {
            deliverSchemeResponse(
                urlSchemeTask,
                requestURL: requestURL,
                resource: ComputerResource(status: 403)
            )
            return
        }

        let isMainRequest = (request.mainDocumentURL == nil) || (request.mainDocumentURL == request.url)
        let state = InFlightSchemeTask()
        taskLock.lock()
        if isClosed {
            taskLock.unlock()
            return
        }
        activeTasks[taskKey] = state
        taskLock.unlock()

        let networkTask = GatewayConnectionEngine.shared.fetchComputerPageResource(
            gateway: gateway,
            origin: origin,
            resource: resourcePath
        ) { [weak self] resource in
            guard let self else { return }
            self.finishSchemeTask(
                urlSchemeTask,
                taskKey: taskKey,
                requestURL: requestURL,
                resource: resource
            )
            if resource.status != 200 && (isMainRequest || resourcePath != "/favicon.ico") {
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.isClosed else { return }
                    self.reportProblem(status: resource.status, isMainFrame: isMainRequest)
                }
            }
        }

        taskLock.lock()
        if state.stopped || isClosed {
            taskLock.unlock()
            networkTask?.cancel()
        } else {
            state.networkTask = networkTask
            taskLock.unlock()
        }
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: WKURLSchemeTask) {
        let taskKey = ObjectIdentifier(urlSchemeTask)
        taskLock.lock()
        let state = activeTasks.removeValue(forKey: taskKey)
        state?.stopped = true
        let taskToCancel = state?.networkTask
        taskLock.unlock()
        taskToCancel?.cancel()
    }

    private func finishSchemeTask(
        _ urlSchemeTask: WKURLSchemeTask,
        taskKey: ObjectIdentifier,
        requestURL: URL,
        resource: ComputerResource
    ) {
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            self.taskLock.lock()
            let state = self.activeTasks.removeValue(forKey: taskKey)
            let canDeliver = !self.isClosed && (state != nil) && (state?.stopped == false)
            self.taskLock.unlock()

            guard canDeliver else { return }
            self.deliverSchemeResponse(urlSchemeTask, requestURL: requestURL, resource: resource)
        }
    }

    private func deliverSchemeResponse(
        _ urlSchemeTask: WKURLSchemeTask,
        requestURL: URL,
        resource: ComputerResource
    ) {
        let statusCode: Int
        if resource.status == 200 {
            statusCode = 200
        } else if (400...599).contains(resource.status) {
            statusCode = resource.status
        } else {
            statusCode = 502
        }

        let headers: [String: String] = [
            "Content-Type": resource.mimeType,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
            "Referrer-Policy": "no-referrer",
            "X-DNS-Prefetch-Control": "off",
            "Content-Security-Policy": Self.previewCSP,
        ]

        if let response = HTTPURLResponse(
            url: requestURL,
            statusCode: statusCode,
            httpVersion: "HTTP/1.1",
            headerFields: headers
        ) {
            urlSchemeTask.didReceive(response)
        } else {
            let fallback = URLResponse(
                url: requestURL,
                mimeType: resource.mimeType,
                expectedContentLength: resource.data.count,
                textEncodingName: "utf-8"
            )
            urlSchemeTask.didReceive(fallback)
        }
        if !resource.data.isEmpty {
            urlSchemeTask.didReceive(resource.data)
        }
        urlSchemeTask.didFinish()
    }

    // MARK: - WKNavigationDelegate & WKUIDelegate

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard !isClosed,
              extractResourcePath(for: navigationAction.request) != nil else {
            decisionHandler(.cancel)
            return
        }
        decisionHandler(.allow)
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        if !hasMainFailure && !isClosed {
            showNotice("正在通过已配对电脑打开网页…")
        }
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard !isClosed else { return }
        if !hasMainFailure {
            hideNotice()
        }
        if explicitTitle == nil,
           let pageTitle = webView.title?.trimmingCharacters(in: .whitespacesAndNewlines),
           !pageTitle.isEmpty {
            titleLabel.text = pageTitle
        }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        guard !isClosed else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if !hasMainFailure {
            reportProblem(status: 503, isMainFrame: true)
        }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        guard !isClosed else { return }
        let nsError = error as NSError
        if nsError.domain == NSURLErrorDomain && nsError.code == NSURLErrorCancelled {
            return
        }
        if !hasMainFailure {
            reportProblem(status: 503, isMainFrame: true)
        }
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        // Disallow popups / external windows in read-only sandbox preview.
        return nil
    }

    // MARK: - Actions & Shutdown

    @objc private func handleReloadTapped() {
        loadInitialOrReload()
    }

    @objc private func handleCloseTapped() {
        shutdown()
        dismiss(animated: true)
    }

    private func shutdown() {
        taskLock.lock()
        let alreadyClosed = isClosed
        isClosed = true
        let pending = activeTasks.values
        activeTasks.removeAll()
        for entry in pending {
            entry.stopped = true
        }
        taskLock.unlock()

        for entry in pending {
            entry.networkTask?.cancel()
        }

        if !alreadyClosed, Thread.isMainThread, let webView = webView {
            webView.stopLoading()
            webView.navigationDelegate = nil
            webView.uiDelegate = nil
        }
    }
}
