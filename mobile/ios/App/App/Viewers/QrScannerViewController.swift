import AVFoundation
import UIKit

/// Native AVFoundation QR code scanner for one-time AgentRelay pairing codes.
final class QrScannerViewController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    private let onResult: (String?) -> Void
    private let sessionQueue = DispatchQueue(label: "local.deskduo.app.qr.session")
    private let captureSession = AVCaptureSession()

    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var captureDevice: AVCaptureDevice?
    private var sessionConfigured = false
    private var hasDeliveredResult = false
    private var torchEnabled = false

    private let previewContainer = UIView()
    private let maskLayer = CAShapeLayer()
    private let reticleLayer = CAShapeLayer()

    private let topBar = UIView()
    private let cancelButton = UIButton(type: .system)
    private let torchButton = UIButton(type: .system)
    private let promptLabel = UILabel()

    private let fallbackContainer = UIStackView()
    private let fallbackIconView = UIImageView()
    private let fallbackMessageLabel = UILabel()
    private let openSettingsButton = UIButton(type: .system)
    private let fallbackCloseButton = UIButton(type: .system)

    init(onResult: @escaping (String?) -> Void) {
        self.onResult = onResult
        super.init(nibName: nil, bundle: nil)
        modalPresentationStyle = .fullScreen
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    override var preferredStatusBarStyle: UIStatusBarStyle {
        .lightContent
    }

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = UIColor(red: 0x0B / 255.0, green: 0x0E / 255.0, blue: 0x14 / 255.0, alpha: 1.0)
        setupOverlayUI()
        checkCameraAuthorizationAndStart()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = previewContainer.bounds
        updateVideoOrientation()
        updateReticleGeometry()
    }

    override func viewWillDisappear(_ animated: Bool) {
        super.viewWillDisappear(animated)
        stopCaptureSession()
    }

    override func viewDidDisappear(_ animated: Bool) {
        super.viewDidDisappear(animated)
        if isBeingDismissed {
            deliverResultIfNeeded(nil)
        }
    }

    deinit {
        turnOffTorchHardware()
        let session = captureSession
        sessionQueue.async {
            if session.isRunning {
                session.stopRunning()
            }
        }
    }

    // MARK: - UI Setup

    private func setupOverlayUI() {
        previewContainer.translatesAutoresizingMaskIntoConstraints = false
        previewContainer.backgroundColor = .black
        view.addSubview(previewContainer)

        maskLayer.fillRule = .evenOdd
        maskLayer.fillColor = UIColor.black.withAlphaComponent(0.58).cgColor
        previewContainer.layer.addSublayer(maskLayer)

        reticleLayer.fillColor = UIColor.clear.cgColor
        reticleLayer.strokeColor = UIColor(red: 0x7A / 255.0, green: 0xB8 / 255.0, blue: 0xFF / 255.0, alpha: 1.0).cgColor
        reticleLayer.lineWidth = 4.0
        reticleLayer.lineCap = .round
        reticleLayer.lineJoin = .round
        previewContainer.layer.addSublayer(reticleLayer)

        topBar.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(topBar)

        cancelButton.translatesAutoresizingMaskIntoConstraints = false
        cancelButton.setTitle("取消", for: .normal)
        cancelButton.setTitleColor(.white, for: .normal)
        cancelButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        cancelButton.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        cancelButton.layer.cornerRadius = 18
        cancelButton.contentEdgeInsets = UIEdgeInsets(top: 8, left: 16, bottom: 8, right: 16)
        cancelButton.addTarget(self, action: #selector(handleCancelTapped), for: .touchUpInside)
        topBar.addSubview(cancelButton)

        torchButton.translatesAutoresizingMaskIntoConstraints = false
        torchButton.setImage(UIImage(systemName: "flashlight.off.fill"), for: .normal)
        torchButton.setTitle(" 手电筒", for: .normal)
        torchButton.tintColor = .white
        torchButton.setTitleColor(.white, for: .normal)
        torchButton.titleLabel?.font = UIFont.systemFont(ofSize: 15, weight: .medium)
        torchButton.backgroundColor = UIColor.black.withAlphaComponent(0.45)
        torchButton.layer.cornerRadius = 18
        torchButton.contentEdgeInsets = UIEdgeInsets(top: 8, left: 14, bottom: 8, right: 14)
        torchButton.isHidden = true
        torchButton.addTarget(self, action: #selector(handleTorchTapped), for: .touchUpInside)
        topBar.addSubview(torchButton)

        promptLabel.translatesAutoresizingMaskIntoConstraints = false
        promptLabel.text = "扫描电脑端 AgentRelay 配对二维码"
        promptLabel.textColor = UIColor.white.withAlphaComponent(0.95)
        promptLabel.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        promptLabel.textAlignment = .center
        promptLabel.numberOfLines = 0
        view.addSubview(promptLabel)

        fallbackContainer.translatesAutoresizingMaskIntoConstraints = false
        fallbackContainer.axis = .vertical
        fallbackContainer.alignment = .center
        fallbackContainer.spacing = 16
        fallbackContainer.isHidden = true
        view.addSubview(fallbackContainer)

        fallbackIconView.image = UIImage(systemName: "qrcode.viewfinder")
        fallbackIconView.tintColor = UIColor(red: 0x7A / 255.0, green: 0xB8 / 255.0, blue: 0xFF / 255.0, alpha: 1.0)
        fallbackIconView.contentMode = .scaleAspectFit
        fallbackIconView.translatesAutoresizingMaskIntoConstraints = false

        fallbackMessageLabel.textColor = UIColor(red: 0xE6 / 255.0, green: 0xEC / 255.0, blue: 0xFA / 255.0, alpha: 1.0)
        fallbackMessageLabel.font = UIFont.systemFont(ofSize: 16, weight: .regular)
        fallbackMessageLabel.textAlignment = .center
        fallbackMessageLabel.numberOfLines = 0

        openSettingsButton.setTitle("前往系统设置", for: .normal)
        openSettingsButton.setTitleColor(.white, for: .normal)
        openSettingsButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
        openSettingsButton.backgroundColor = UIColor(red: 0x2F / 255.0, green: 0x6F / 255.0, blue: 0xED / 255.0, alpha: 1.0)
        openSettingsButton.layer.cornerRadius = 12
        openSettingsButton.contentEdgeInsets = UIEdgeInsets(top: 12, left: 24, bottom: 12, right: 24)
        openSettingsButton.isHidden = true
        openSettingsButton.addTarget(self, action: #selector(handleOpenSettingsTapped), for: .touchUpInside)

        fallbackCloseButton.setTitle("关闭", for: .normal)
        fallbackCloseButton.setTitleColor(UIColor(red: 0xAB / 255.0, green: 0xCF / 255.0, blue: 0xFF / 255.0, alpha: 1.0), for: .normal)
        fallbackCloseButton.titleLabel?.font = UIFont.systemFont(ofSize: 16, weight: .medium)
        fallbackCloseButton.contentEdgeInsets = UIEdgeInsets(top: 10, left: 24, bottom: 10, right: 24)
        fallbackCloseButton.addTarget(self, action: #selector(handleCancelTapped), for: .touchUpInside)

        fallbackContainer.addArrangedSubview(fallbackIconView)
        fallbackContainer.addArrangedSubview(fallbackMessageLabel)
        fallbackContainer.addArrangedSubview(openSettingsButton)
        fallbackContainer.addArrangedSubview(fallbackCloseButton)

        NSLayoutConstraint.activate([
            previewContainer.topAnchor.constraint(equalTo: view.topAnchor),
            previewContainer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            previewContainer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
            previewContainer.bottomAnchor.constraint(equalTo: view.bottomAnchor),

            topBar.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            topBar.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 16),
            topBar.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -16),
            topBar.heightAnchor.constraint(equalToConstant: 44),

            cancelButton.leadingAnchor.constraint(equalTo: topBar.leadingAnchor),
            cancelButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            torchButton.trailingAnchor.constraint(equalTo: topBar.trailingAnchor),
            torchButton.centerYAnchor.constraint(equalTo: topBar.centerYAnchor),

            promptLabel.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 24),
            promptLabel.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -24),
            promptLabel.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -64),

            fallbackContainer.centerYAnchor.constraint(equalTo: view.centerYAnchor),
            fallbackContainer.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor, constant: 32),
            fallbackContainer.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor, constant: -32),

            fallbackIconView.widthAnchor.constraint(equalToConstant: 56),
            fallbackIconView.heightAnchor.constraint(equalToConstant: 56),
        ])
    }

    private func updateReticleGeometry() {
        let bounds = previewContainer.bounds
        guard bounds.width > 0, bounds.height > 0 else { return }

        let side = min(min(bounds.width, bounds.height) * 0.68, 280.0)
        let cutoutRect = CGRect(
            x: (bounds.width - side) / 2.0,
            y: (bounds.height - side) / 2.0 - 24.0,
            width: side,
            height: side
        )

        let fullPath = UIBezierPath(rect: bounds)
        let holePath = UIBezierPath(roundedRect: cutoutRect, cornerRadius: 16.0)
        fullPath.append(holePath)
        maskLayer.frame = bounds
        maskLayer.path = fullPath.cgPath

        let cornerLength: CGFloat = 28.0
        let cornerPath = UIBezierPath()

        // Top-left
        cornerPath.move(to: CGPoint(x: cutoutRect.minX, y: cutoutRect.minY + cornerLength))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.minX, y: cutoutRect.minY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.minX + cornerLength, y: cutoutRect.minY))

        // Top-right
        cornerPath.move(to: CGPoint(x: cutoutRect.maxX - cornerLength, y: cutoutRect.minY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.maxX, y: cutoutRect.minY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.maxX, y: cutoutRect.minY + cornerLength))

        // Bottom-right
        cornerPath.move(to: CGPoint(x: cutoutRect.maxX, y: cutoutRect.maxY - cornerLength))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.maxX, y: cutoutRect.maxY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.maxX - cornerLength, y: cutoutRect.maxY))

        // Bottom-left
        cornerPath.move(to: CGPoint(x: cutoutRect.minX + cornerLength, y: cutoutRect.maxY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.minX, y: cutoutRect.maxY))
        cornerPath.addLine(to: CGPoint(x: cutoutRect.minX, y: cutoutRect.maxY - cornerLength))

        reticleLayer.frame = bounds
        reticleLayer.path = cornerPath.cgPath
    }

    // MARK: - Camera Authorization & Capture

    private func checkCameraAuthorizationAndStart() {
        let status = AVCaptureDevice.authorizationStatus(for: .video)
        switch status {
        case .authorized:
            configureAndStartCapture()
        case .notDetermined:
            AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                DispatchQueue.main.async {
                    guard let self else { return }
                    if granted {
                        self.configureAndStartCapture()
                    } else {
                        self.showFallback(
                            message: "需要相机权限才能扫描配对二维码。请在系统「设置 → AgentRelay → 相机」中开启权限，或返回手动粘贴配对信息。",
                            showSettings: true
                        )
                    }
                }
            }
        case .denied, .restricted:
            showFallback(
                message: "未获得相机权限，无法扫描配对二维码。请在系统「设置 → AgentRelay → 相机」中开启权限，或返回手动粘贴配对信息。",
                showSettings: true
            )
        @unknown default:
            showFallback(
                message: "当前无法访问相机，请返回手动粘贴配对信息。",
                showSettings: false
            )
        }
    }

    private func configureAndStartCapture() {
        guard let device = AVCaptureDevice.default(for: .video) else {
            showFallback(
                message: "当前设备没有可用相机（或处于模拟器环境），请返回手动粘贴电脑端的配对信息。",
                showSettings: false
            )
            return
        }

        captureDevice = device
        torchButton.isHidden = !device.hasTorch

        sessionQueue.async { [weak self] in
            guard let self else { return }
            if !self.sessionConfigured {
                self.captureSession.beginConfiguration()
                if self.captureSession.canSetSessionPreset(.high) {
                    self.captureSession.sessionPreset = .high
                }

                do {
                    let input = try AVCaptureDeviceInput(device: device)
                    guard self.captureSession.canAddInput(input) else {
                        self.captureSession.commitConfiguration()
                        DispatchQueue.main.async {
                            self.showFallback(message: "无法启动相机输入，请关闭其他占用相机的应用后重试。", showSettings: false)
                        }
                        return
                    }
                    self.captureSession.addInput(input)

                    let metadataOutput = AVCaptureMetadataOutput()
                    guard self.captureSession.canAddOutput(metadataOutput) else {
                        self.captureSession.commitConfiguration()
                        DispatchQueue.main.async {
                            self.showFallback(message: "当前设备不支持二维码识别，请返回手动粘贴配对信息。", showSettings: false)
                        }
                        return
                    }
                    self.captureSession.addOutput(metadataOutput)
                    metadataOutput.setMetadataObjectsDelegate(self, queue: DispatchQueue.main)
                    if metadataOutput.availableMetadataObjectTypes.contains(.qr) {
                        metadataOutput.metadataObjectTypes = [.qr]
                    } else {
                        self.captureSession.commitConfiguration()
                        DispatchQueue.main.async {
                            self.showFallback(message: "当前设备不支持二维码识别，请返回手动粘贴配对信息。", showSettings: false)
                        }
                        return
                    }

                    if device.isFocusModeSupported(.continuousAutoFocus) {
                        try? device.lockForConfiguration()
                        device.focusMode = .continuousAutoFocus
                        device.unlockForConfiguration()
                    }

                    self.captureSession.commitConfiguration()
                    self.sessionConfigured = true
                } catch {
                    self.captureSession.commitConfiguration()
                    DispatchQueue.main.async {
                        self.showFallback(message: "无法打开相机，请检查相机权限或占用状态后重试。", showSettings: false)
                    }
                    return
                }
            }

            DispatchQueue.main.async {
                if self.previewLayer == nil {
                    let layer = AVCaptureVideoPreviewLayer(session: self.captureSession)
                    layer.videoGravity = .resizeAspectFill
                    layer.frame = self.previewContainer.bounds
                    self.previewContainer.layer.insertSublayer(layer, at: 0)
                    self.previewLayer = layer
                    self.updateVideoOrientation()
                }
            }

            if !self.captureSession.isRunning {
                self.captureSession.startRunning()
            }
        }
    }

    private func updateVideoOrientation() {
        guard let connection = previewLayer?.connection, connection.isVideoOrientationSupported else {
            return
        }
        let orientation = view.window?.windowScene?.interfaceOrientation ?? .portrait
        switch orientation {
        case .landscapeLeft:
            connection.videoOrientation = .landscapeLeft
        case .landscapeRight:
            connection.videoOrientation = .landscapeRight
        case .portraitUpsideDown:
            connection.videoOrientation = .portraitUpsideDown
        default:
            connection.videoOrientation = .portrait
        }
    }

    private func stopCaptureSession() {
        setTorch(enabled: false)
        sessionQueue.async { [captureSession] in
            if captureSession.isRunning {
                captureSession.stopRunning()
            }
        }
    }

    private func showFallback(message: String, showSettings: Bool) {
        previewContainer.isHidden = true
        promptLabel.isHidden = true
        torchButton.isHidden = true
        fallbackContainer.isHidden = false
        fallbackMessageLabel.text = message
        openSettingsButton.isHidden = !showSettings
    }

    private func turnOffTorchHardware() {
        guard let device = captureDevice, device.hasTorch else { return }
        do {
            try device.lockForConfiguration()
            device.torchMode = .off
            device.unlockForConfiguration()
            torchEnabled = false
        } catch {
            // Ignore torch hardware errors on unsupported configurations.
        }
    }

    private func setTorch(enabled: Bool) {
        guard let device = captureDevice, device.hasTorch else { return }
        do {
            try device.lockForConfiguration()
            device.torchMode = enabled ? .on : .off
            device.unlockForConfiguration()
            torchEnabled = enabled
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                let iconName = enabled ? "flashlight.on.fill" : "flashlight.off.fill"
                self.torchButton.setImage(UIImage(systemName: iconName), for: .normal)
                self.torchButton.backgroundColor = enabled
                    ? UIColor(red: 0x2F / 255.0, green: 0x6F / 255.0, blue: 0xED / 255.0, alpha: 0.85)
                    : UIColor.black.withAlphaComponent(0.45)
            }
        } catch {
            // Ignore torch hardware errors on unsupported configurations.
        }
    }

    // MARK: - AVCaptureMetadataOutputObjectsDelegate

    func metadataOutput(
        _ output: AVCaptureMetadataOutput,
        didOutput metadataObjects: [AVMetadataObject],
        from connection: AVCaptureConnection
    ) {
        guard !hasDeliveredResult else { return }
        for object in metadataObjects {
            guard let readable = object as? AVMetadataMachineReadableCodeObject,
                  readable.type == .qr,
                  let rawValue = readable.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !rawValue.isEmpty else {
                continue
            }
            hasDeliveredResult = true
            let haptic = UIImpactFeedbackGenerator(style: .medium)
            haptic.prepare()
            haptic.impactOccurred()

            stopCaptureSession()
            dismiss(animated: true) { [onResult] in
                onResult(rawValue)
            }
            return
        }
    }

    // MARK: - Actions

    @objc private func handleCancelTapped() {
        stopCaptureSession()
        dismiss(animated: true) { [weak self] in
            self?.deliverResultIfNeeded(nil)
        }
    }

    @objc private func handleTorchTapped() {
        setTorch(enabled: !torchEnabled)
    }

    @objc private func handleOpenSettingsTapped() {
        guard let url = URL(string: UIApplication.openSettingsURLString),
              UIApplication.shared.canOpenURL(url) else {
            return
        }
        UIApplication.shared.open(url, options: [:], completionHandler: nil)
    }

    private func deliverResultIfNeeded(_ value: String?) {
        guard !hasDeliveredResult else { return }
        hasDeliveredResult = true
        onResult(value)
    }
}
