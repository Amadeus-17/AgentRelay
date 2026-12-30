import PDFKit
import UIKit

/// Native PDFKit viewer for workspace/history PDFs downloaded via GatewayConnectionEngine.
/// Never passes raw PDF bytes through the WebView bridge; cleans up temp files on dismiss/deinit.
final class PdfViewerViewController: UIViewController {
    private let gateway: String
    private let path: String
    private let displayTitle: String
    private let initialPage: Int?

    private let toolbarView = UIView()
    private let toolbarSeparator = UIView()
    private let titleLabel = UILabel()
    private let pageBadgeButton = UIButton(type: .system)
    private let shareButton = UIButton(type: .system)
    private let closeButton = UIButton(type: .system)

    private let pdfView = PDFView()

    private let overlayContainer = UIStackView()
    private let spinner = UIActivityIndicatorView(style: .medium)
    private let progressView = UIProgressView(progressViewStyle: .default)
    private let stageLabel = UILabel()
    private let retryButton = UIButton(type: .system)

    private var activeTask: URLSessionTask?
    private var tempFileURL: URL?
    private var loadGeneration: UInt64 = 0
    private var isClosed = false
    private var hasAppliedInitialPage = false

    init(gateway: String, path: String, title: String? = nil, initialPage: Int? = nil) {
        self.gateway = gateway
        self.path = path
        let fallbackName = (path as NSString).lastPathComponent
        let cleanTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        self.displayTitle = cleanTitle.isEmpty ? (fallbackName.isEmpty ? "PDF 预览" : fallbackName) : cleanTitle
        self.initialPage = initialPage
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
        setupUI()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handlePdfPageChanged),
            name: Notification.Name.PDFViewPageChanged,
            object: pdfView
        )
        startDownload()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed {
            cleanupResources()
        }
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        cleanupResources()
    }

    // MARK: - UI Setup

    private func setupUI() {
        toolbarView.translatesAutoresizingMaskIntoConstraints = false
        toolbarView.backgroundColor = .secondarySystemBackground
        view.addSubview(toolbarView)

        toolbarSeparator.translatesAutoresizingMaskIntoConstraints = false
        toolbarSeparator.backgroundColor = .separator
        toolbarView.addSubview(toolbarSeparator)

        titleLabel.translatesAutoresizingMaskIntoConstraints = false
        titleLabel.text = displayTitle
        titleLabel.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
        titleLabel.textColor = .label
        titleLabel.lineBreakMode = .byTruncatingMiddle
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        toolbarView.addSubview(titleLabel)

        pageBadgeButton.translatesAutoresizingMaskIntoConstraints = false
        pageBadgeButton.setTitle("第 — / — 页", for: .normal)
        pageBadgeButton.setTitleColor(.secondaryLabel, for: .normal)
        pageBadgeButton.titleLabel?.font = UIFont.monospacedDigitSystemFont(ofSize: 12, weight: .medium)
        pageBadgeButton.backgroundColor = .tertiarySystemFill
        pageBadgeButton.layer.cornerRadius = 12
        pageBadgeButton.contentEdgeInsets = UIEdgeInsets(top: 5, left: 10, bottom: 5, right: 10)
        pageBadgeButton.isEnabled = false
        pageBadgeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        pageBadgeButton.addTarget(self, action: #selector(handlePageBadgeTapped), for: .touchUpInside)
        toolbarView.addSubview(pageBadgeButton)

        shareButton.translatesAutoresizingMaskIntoConstraints = false
        shareButton.setImage(UIImage(systemName: "square.and.arrow.up"), for: .normal)
        shareButton.tintColor = .systemBlue
        shareButton.isEnabled = false
        shareButton.accessibilityLabel = "分享 PDF"
        shareButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        shareButton.addTarget(self, action: #selector(handleShareTapped), for: .touchUpInside)
        toolbarView.addSubview(shareButton)

        closeButton.translatesAutoresizingMaskIntoConstraints = false
        closeButton.setTitle("关闭", for: .normal)
        closeButton.setTitleColor(.systemBlue, for: .normal)
        closeButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        closeButton.accessibilityLabel = "关闭 PDF 预览"
        closeButton.setContentCompressionResistancePriority(.required, for: .horizontal)
        closeButton.addTarget(self, action: #selector(handleCloseTapped), for: .touchUpInside)
        toolbarView.addSubview(closeButton)

        pdfView.translatesAutoresizingMaskIntoConstraints = false
        pdfView.autoScales = true
        pdfView.displayMode = .singlePageContinuous
        pdfView.displayDirection = .vertical
        pdfView.displaysPageBreaks = true
        pdfView.backgroundColor = .systemGroupedBackground
        view.addSubview(pdfView)

        overlayContainer.translatesAutoresizingMaskIntoConstraints = false
        overlayContainer.axis = .vertical
        overlayContainer.alignment = .center
        overlayContainer.spacing = 14
        view.addSubview(overlayContainer)

        spinner.hidesWhenStopped = true
        spinner.color = .secondaryLabel

        progressView.translatesAutoresizingMaskIntoConstraints = false
        progressView.progressTintColor = .systemBlue
        progressView.trackTintColor = .tertiarySystemFill
        progressView.progress = 0

        stageLabel.font = UIFont.systemFont(ofSize: 14, weight: .regular)
        stageLabel.textColor = .label
        stageLabel.textAlignment = .center
        stageLabel.numberOfLines = 0

        retryButton.setTitle("重新加载", for: .normal)
        retryButton.setTitleColor(.white, for: .normal)
        retryButton.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
        retryButton.backgroundColor = .systemBlue
        retryButton.layer.cornerRadius = 10
        retryButton.contentEdgeInsets = UIEdgeInsets(top: 10, left: 22, bottom: 10, right: 22)
        retryButton.isHidden = true
        retryButton.addTarget(self, action: #selector(handleRetryTapped), for: .touchUpInside)

        overlayContainer.addArrangedSubview(spinner)
        overlayContainer.addArrangedSubview(progressView)
        overlayContainer.addArrangedSubview(stageLabel)
        overlayContainer.addArrangedSubview(retryButton)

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
            titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: pageBadgeButton.leadingAnchor, constant: -10),

            pageBadgeButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            pageBadgeButton.trailingAnchor.constraint(equalTo: shareButton.leadingAnchor, constant: -10),

            shareButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            shareButton.trailingAnchor.constraint(equalTo: closeButton.leadingAnchor, constant: -12),
            shareButton.widthAnchor.constraint(equalToConstant: 34),
            shareButton.heightAnchor.constraint(equalToConstant: 34),

            closeButton.centerYAnchor.constraint(equalTo: titleLabel.centerYAnchor),
            closeButton.trailingAnchor.constraint(equalTo: toolbarView.safeAreaLayoutGuide.trailingAnchor, constant: -14),

            pdfView.topAnchor.constraint(equalTo: toolbarView.bottomAnchor),
            pdfView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            pdfView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            pdfView.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            overlayContainer.centerYAnchor.constraint(equalTo: pdfView.centerYAnchor),
            overlayContainer.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 28),
            overlayContainer.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -28),

            progressView.widthAnchor.constraint(equalTo: overlayContainer.widthAnchor, multiplier: 0.78),
            progressView.heightAnchor.constraint(equalToConstant: 4),
        ])
    }

    // MARK: - Download & Rendering

    private func startDownload() {
        cancelActiveDownloadOnly()
        removeTempFile()
        pdfView.document = nil
        shareButton.isEnabled = false
        pageBadgeButton.isEnabled = false
        pageBadgeButton.setTitle("第 — / — 页", for: .normal)
        hasAppliedInitialPage = false

        loadGeneration &+= 1
        let currentGen = loadGeneration
        let transferId = mediaProgressKey(gateway: gateway, path: path)

        showLoading(stageText: "连接请求 · 正在连接电脑…", fraction: nil)

        activeTask = GatewayConnectionEngine.shared.downloadPdfToTempFile(
            gateway: gateway,
            path: path,
            transferId: transferId,
            onProgress: { [weak self] progress in
                DispatchQueue.main.async {
                    guard let self, !self.isClosed, self.loadGeneration == currentGen else { return }
                    let fraction: Float?
                    if let total = progress.totalBytes, total > 0 {
                        fraction = Float(min(max(0.0, Double(progress.bytesRead) / Double(total)), 1.0))
                    } else if progress.stage == .decode {
                        fraction = 1.0
                    } else {
                        fraction = nil
                    }
                    let text = progress.statusText.isEmpty
                        ? "\(progress.stage.label)…"
                        : progress.statusText
                    self.showLoading(stageText: text, fraction: fraction)
                }
            },
            completion: { [weak self] result in
                DispatchQueue.main.async {
                    guard let self else {
                        if case .success(let fileURL) = result {
                            try? FileManager.default.removeItem(at: fileURL)
                        }
                        return
                    }
                    if self.isClosed || self.loadGeneration != currentGen {
                        if case .success(let fileURL) = result {
                            try? FileManager.default.removeItem(at: fileURL)
                        }
                        return
                    }
                    self.activeTask = nil

                    switch result {
                    case .success(let fileURL):
                        self.loadDownloadedPdf(fileURL: fileURL, generation: currentGen)
                    case .failure(let error):
                        let message = error.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
                        self.showError(message.isEmpty ? "无法加载 PDF，请检查连接后重试。" : message)
                    }
                }
            }
        )
    }

    private func loadDownloadedPdf(fileURL: URL, generation: UInt64) {
        tempFileURL = fileURL
        showLoading(stageText: "解析渲染 · 正在打开 PDF…", fraction: 1.0)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let document = PDFDocument(url: fileURL)
            DispatchQueue.main.async {
                guard let self, !self.isClosed, self.loadGeneration == generation else {
                    try? FileManager.default.removeItem(at: fileURL)
                    return
                }
                guard let document else {
                    self.removeTempFile()
                    self.showError("解析渲染阶段失败：PDF 内容损坏或无法解码，请在电脑检查原文件。")
                    return
                }
                if document.isLocked {
                    self.removeTempFile()
                    self.showError("解析渲染阶段失败：PDF 受密码保护，请在电脑上打开。")
                    return
                }
                guard document.pageCount > 0 else {
                    self.removeTempFile()
                    self.showError("解析渲染阶段失败：PDF 没有可显示的页面。")
                    return
                }

                self.pdfView.document = document
                self.pdfView.autoScales = true
                self.overlayContainer.isHidden = true
                self.spinner.stopAnimating()
                self.shareButton.isEnabled = true
                self.pageBadgeButton.isEnabled = document.pageCount > 1

                self.jumpToInitialPageIfNeeded(in: document)
                self.updatePageBadge()

                // Re-apply initial page once after the first PDFView layout pass so scroll offset sticks.
                DispatchQueue.main.async { [weak self] in
                    guard let self, !self.isClosed, self.loadGeneration == generation,
                          let currentDoc = self.pdfView.document else { return }
                    if !self.hasAppliedInitialPage {
                        self.jumpToInitialPageIfNeeded(in: currentDoc)
                    }
                    self.updatePageBadge()
                }
            }
        }
    }

    private func jumpToInitialPageIfNeeded(in document: PDFDocument) {
        guard let initialPage,
              initialPage >= 1,
              initialPage <= document.pageCount,
              let targetPage = document.page(at: initialPage - 1) else {
            hasAppliedInitialPage = true
            return
        }
        pdfView.go(to: targetPage)
        if pdfView.bounds.width > 0 && pdfView.bounds.height > 0 {
            hasAppliedInitialPage = true
        }
    }

    private func showLoading(stageText: String, fraction: Float?) {
        overlayContainer.isHidden = false
        retryButton.isHidden = true
        stageLabel.text = stageText
        stageLabel.textColor = .label
        spinner.startAnimating()
        if let fraction {
            progressView.isHidden = false
            progressView.setProgress(fraction, animated: true)
        } else {
            progressView.isHidden = true
            progressView.progress = 0
        }
    }

    private func showError(_ message: String) {
        overlayContainer.isHidden = false
        spinner.stopAnimating()
        progressView.isHidden = true
        stageLabel.text = message
        stageLabel.textColor = .secondaryLabel
        retryButton.isHidden = false
    }

    private func updatePageBadge() {
        guard let document = pdfView.document, document.pageCount > 0 else {
            pageBadgeButton.setTitle("第 — / — 页", for: .normal)
            return
        }
        let currentIndex: Int
        if let currentPage = pdfView.currentPage {
            currentIndex = document.index(for: currentPage)
        } else {
            currentIndex = 0
        }
        let pageNumber = min(max(1, currentIndex + 1), document.pageCount)
        pageBadgeButton.setTitle("第 \(pageNumber) / \(document.pageCount) 页", for: .normal)
    }

    // MARK: - Actions

    @objc private func handlePdfPageChanged() {
        updatePageBadge()
    }

    @objc private func handlePageBadgeTapped() {
        guard let document = pdfView.document, document.pageCount > 1 else { return }
        let pageCount = document.pageCount
        let current = (pdfView.currentPage.map { document.index(for: $0) + 1 }) ?? 1

        let alert = UIAlertController(
            title: "跳转到页码",
            message: "请输入 1 到 \(pageCount) 之间的页码",
            preferredStyle: .alert
        )
        alert.addTextField { field in
            field.keyboardType = .numberPad
            field.placeholder = "1 – \(pageCount)"
            field.text = "\(current)"
        }
        alert.addAction(UIAlertAction(title: "取消", style: .cancel))
        alert.addAction(UIAlertAction(title: "跳转", style: .default) { [weak self] _ in
            guard let self,
                  let raw = alert.textFields?.first?.text?.trimmingCharacters(in: .whitespacesAndNewlines),
                  let pageNum = Int(raw),
                  pageNum >= 1,
                  pageNum <= pageCount,
                  let page = document.page(at: pageNum - 1) else {
                return
            }
            self.pdfView.go(to: page)
            self.updatePageBadge()
        })
        present(alert, animated: true)
    }

    @objc private func handleShareTapped() {
        guard let fileURL = tempFileURL, FileManager.default.fileExists(atPath: fileURL.path) else {
            return
        }
        let activityVC = UIActivityViewController(activityItems: [fileURL], applicationActivities: nil)
        if let popover = activityVC.popoverPresentationController {
            popover.sourceView = shareButton
            popover.sourceRect = shareButton.bounds
        }
        present(activityVC, animated: true)
    }

    @objc private func handleRetryTapped() {
        startDownload()
    }

    @objc private func handleCloseTapped() {
        cleanupResources()
        dismiss(animated: true)
    }

    // MARK: - Cleanup

    private func cancelActiveDownloadOnly() {
        activeTask?.cancel()
        activeTask = nil
    }

    private func removeTempFile() {
        if let url = tempFileURL {
            tempFileURL = nil
            try? FileManager.default.removeItem(at: url)
        }
    }

    private func cleanupResources() {
        isClosed = true
        loadGeneration &+= 1
        cancelActiveDownloadOnly()
        if Thread.isMainThread {
            pdfView.document = nil
        }
        removeTempFile()
    }
}
