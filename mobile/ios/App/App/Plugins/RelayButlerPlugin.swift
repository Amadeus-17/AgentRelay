import AVFoundation
import Capacitor
import Foundation
import Speech
import UIKit

/// Capacitor bridge for Butler RPC requests and push-to-talk Chinese speech recognition
/// powered by Apple's Speech framework and AVAudioEngine.
@objc(RelayButlerPlugin)
public final class RelayButlerPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "RelayButlerPlugin"
    public let jsName = "RelayButler"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "ask", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "prepare", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "release", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "listen", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "finish", returnType: CAPPluginReturnPromise),
    ]

    private let speechQueue = DispatchQueue(label: "local.deskduo.app.butler.speech")
    private let audioEngine = AVAudioEngine()
    private var speechRecognizer: SFSpeechRecognizer?
    private var recognitionRequest: SFSpeechAudioBufferRecognitionRequest?
    private var recognitionTask: SFSpeechRecognitionTask?
    private var hasAudioTap = false

    private var activeSessionToken: UUID?
    private var activeCaptureId: String?
    private var pendingListenCall: CAPPluginCall?
    private var pendingFinishCall: CAPPluginCall?
    private var finishTimeoutWorkItem: DispatchWorkItem?
    private var maxDurationWorkItem: DispatchWorkItem?
    private var latestTranscript = ""
    private var isCancelling = false
    private var isFinishing = false

    private static let finishGraceSeconds: TimeInterval = 1.2
    private static let maxCaptureSeconds: TimeInterval = 60.0

    public override func load() {
        super.load()
        speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleAppWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        finishTimeoutWorkItem?.cancel()
        maxDurationWorkItem?.cancel()
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if hasAudioTap {
            audioEngine.inputNode.removeTap(onBus: 0)
        }
        recognitionRequest?.endAudio()
        recognitionTask?.cancel()
    }

    @objc private func handleAppWillResignActive() {
        speechQueue.async { [weak self] in
            guard let self, self.activeSessionToken != nil else { return }
            self.teardownRecognitionLocked(resolveListenWithText: "", emitIdle: true)
        }
    }

    // MARK: - Butler Gateway RPC

    @objc func ask(_ call: CAPPluginCall) {
        GatewayConnectionEngine.shared.butlerCall(call)
    }

    // MARK: - Speech Recognition Lifecycle

    @objc func prepare(_ call: CAPPluginCall) {
        ensureRecognizer { [weak self] recognizer in
            guard let self else {
                call.reject("语音模块不可用。", "SPEECH_UNAVAILABLE")
                return
            }
            guard let recognizer, recognizer.isAvailable else {
                call.reject("当前设备暂不支持语音识别，也可以直接打字。", "SPEECH_UNAVAILABLE")
                return
            }
            self.requestMicrophoneAndSpeechPermissions { granted in
                if granted {
                    call.resolve(["available": true])
                } else {
                    call.reject("请在系统设置中允许麦克风与语音识别权限，也可以直接打字。", "SPEECH_PERMISSION")
                }
            }
        }
    }

    @objc func listen(_ call: CAPPluginCall) {
        let captureId = call.getString("id")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let holdToResolve = (captureId?.isEmpty == false)

        ensureRecognizer { [weak self] recognizer in
            guard let self else {
                call.reject("语音模块不可用。", "SPEECH_UNAVAILABLE")
                return
            }
            guard let recognizer, recognizer.isAvailable else {
                call.reject("当前设备暂不支持语音识别，也可以直接打字。", "SPEECH_UNAVAILABLE")
                return
            }

            self.requestMicrophoneAndSpeechPermissions { granted in
                guard granted else {
                    call.reject("请在系统设置中允许麦克风与语音识别权限，也可以直接打字。", "SPEECH_PERMISSION")
                    return
                }

                self.speechQueue.async {
                    if self.activeSessionToken != nil {
                        self.teardownRecognitionLocked(resolveListenWithText: "", emitIdle: false)
                    }

                    let sessionToken = UUID()
                    self.activeSessionToken = sessionToken
                    self.activeCaptureId = holdToResolve ? captureId : nil
                    self.pendingListenCall = holdToResolve ? call : nil
                    self.pendingFinishCall = nil
                    self.latestTranscript = ""
                    self.isCancelling = false
                    self.isFinishing = false

                    do {
                        try self.startAudioAndRecognitionLocked(recognizer: recognizer, sessionToken: sessionToken)
                    } catch {
                        self.teardownRecognitionLocked(resolveListenWithText: nil, emitIdle: true)
                        call.reject("无法启动录音，请检查麦克风权限和占用情况。", "SPEECH_UNAVAILABLE", error)
                        return
                    }

                    self.emitSpeechEvent(["phase": "ready"])

                    if !holdToResolve {
                        call.resolve(["listening": true])
                    }

                    let maxWork = DispatchWorkItem { [weak self] in
                        guard let self, self.activeSessionToken == sessionToken else { return }
                        self.beginFinishLocked(cancel: false, finishCall: nil)
                    }
                    self.maxDurationWorkItem = maxWork
                    self.speechQueue.asyncAfter(deadline: .now() + Self.maxCaptureSeconds, execute: maxWork)
                }
            }
        }
    }

    @objc func finish(_ call: CAPPluginCall) {
        let requestedId = call.getString("id")?.trimmingCharacters(in: .whitespacesAndNewlines)
        let cancel = call.getBool("cancel") ?? false

        speechQueue.async { [weak self] in
            guard let self else {
                call.resolve(["text": ""])
                return
            }
            guard self.activeSessionToken != nil else {
                self.emitSpeechEvent(["phase": "idle"])
                call.resolve(["text": ""])
                return
            }
            if let requestedId, !requestedId.isEmpty,
               let activeId = self.activeCaptureId,
               requestedId != activeId {
                call.resolve(["text": ""])
                return
            }
            self.beginFinishLocked(cancel: cancel, finishCall: call)
        }
    }

    @objc func release(_ call: CAPPluginCall) {
        speechQueue.async { [weak self] in
            guard let self else {
                call.resolve([:])
                return
            }
            let wasActive = self.activeSessionToken != nil
            self.teardownRecognitionLocked(resolveListenWithText: "", emitIdle: wasActive)
            call.resolve([:])
        }
    }

    // MARK: - Internal Speech Engine

    private func ensureRecognizer(completion: @escaping (SFSpeechRecognizer?) -> Void) {
        speechQueue.async { [weak self] in
            guard let self else {
                completion(nil)
                return
            }
            if self.speechRecognizer == nil {
                self.speechRecognizer = SFSpeechRecognizer(locale: Locale(identifier: "zh-CN")) ?? SFSpeechRecognizer()
            }
            completion(self.speechRecognizer)
        }
    }

    private func requestMicrophoneAndSpeechPermissions(completion: @escaping (Bool) -> Void) {
        let audioSession = AVAudioSession.sharedInstance()
        let handleMicResult: (Bool) -> Void = { micGranted in
            guard micGranted else {
                completion(false)
                return
            }
            switch SFSpeechRecognizer.authorizationStatus() {
            case .authorized:
                completion(true)
            case .notDetermined:
                SFSpeechRecognizer.requestAuthorization { status in
                    completion(status == .authorized)
                }
            default:
                completion(false)
            }
        }

        switch audioSession.recordPermission {
        case .granted:
            handleMicResult(true)
        case .undetermined:
            audioSession.requestRecordPermission { granted in
                handleMicResult(granted)
            }
        case .denied:
            completion(false)
        @unknown default:
            completion(false)
        }
    }

    private func startAudioAndRecognitionLocked(recognizer: SFSpeechRecognizer, sessionToken: UUID) throws {
        let audioSession = AVAudioSession.sharedInstance()
        try audioSession.setCategory(
            .playAndRecord,
            mode: .measurement,
            options: [.duckOthers, .defaultToSpeaker, .allowBluetooth]
        )
        try audioSession.setActive(true, options: .notifyOthersOnDeactivation)

        let request = SFSpeechAudioBufferRecognitionRequest()
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        self.recognitionRequest = request

        let inputNode = audioEngine.inputNode
        if hasAudioTap {
            inputNode.removeTap(onBus: 0)
            hasAudioTap = false
        }

        let recordingFormat = inputNode.outputFormat(forBus: 0)
        guard recordingFormat.sampleRate > 0, recordingFormat.channelCount > 0 else {
            throw NSError(
                domain: "RelayButlerSpeech",
                code: -1,
                userInfo: [NSLocalizedDescriptionKey: "Invalid audio input format"]
            )
        }

        inputNode.installTap(onBus: 0, bufferSize: 1024, format: recordingFormat) { [weak request] buffer, _ in
            request?.append(buffer)
        }
        hasAudioTap = true

        audioEngine.prepare()
        try audioEngine.start()

        self.recognitionTask = recognizer.recognitionTask(with: request) { [weak self] result, error in
            guard let self else { return }
            self.speechQueue.async {
                guard self.activeSessionToken == sessionToken else { return }

                if let result {
                    let transcript = result.bestTranscription.formattedString
                        .trimmingCharacters(in: .whitespacesAndNewlines)
                    if !transcript.isEmpty {
                        self.latestTranscript = transcript
                        if !self.isCancelling {
                            self.emitSpeechEvent([
                                "phase": "partial",
                                "text": transcript,
                            ])
                        }
                    }

                    if result.isFinal {
                        let finalText = self.isCancelling ? "" : self.latestTranscript
                        self.completeSessionLocked(finalText: finalText)
                        return
                    }
                }

                if error != nil {
                    let finalText = self.isCancelling ? "" : self.latestTranscript
                    self.completeSessionLocked(finalText: finalText)
                }
            }
        }
    }

    private func beginFinishLocked(cancel: Bool, finishCall: CAPPluginCall?) {
        if let finishCall {
            pendingFinishCall?.resolve(["text": ""])
            pendingFinishCall = finishCall
        }

        if cancel {
            isCancelling = true
            isFinishing = true
            completeSessionLocked(finalText: "")
            return
        }

        if isFinishing {
            return
        }
        isFinishing = true

        stopAudioInputLocked()
        recognitionRequest?.endAudio()

        guard let sessionToken = activeSessionToken else {
            completeSessionLocked(finalText: latestTranscript)
            return
        }

        finishTimeoutWorkItem?.cancel()
        let timeoutWork = DispatchWorkItem { [weak self] in
            guard let self, self.activeSessionToken == sessionToken else { return }
            let finalText = self.isCancelling ? "" : self.latestTranscript
            self.completeSessionLocked(finalText: finalText)
        }
        finishTimeoutWorkItem = timeoutWork
        speechQueue.asyncAfter(deadline: .now() + Self.finishGraceSeconds, execute: timeoutWork)
    }

    private func completeSessionLocked(finalText: String) {
        let listenCall = pendingListenCall
        let finishCall = pendingFinishCall
        pendingListenCall = nil
        pendingFinishCall = nil

        teardownRecognitionLocked(resolveListenWithText: nil, emitIdle: true)

        listenCall?.resolve(["text": finalText])
        finishCall?.resolve(["text": finalText])
    }

    private func stopAudioInputLocked() {
        if audioEngine.isRunning {
            audioEngine.stop()
        }
        if hasAudioTap {
            audioEngine.inputNode.removeTap(onBus: 0)
            hasAudioTap = false
        }
    }

    private func teardownRecognitionLocked(resolveListenWithText fallbackText: String?, emitIdle: Bool) {
        finishTimeoutWorkItem?.cancel()
        finishTimeoutWorkItem = nil
        maxDurationWorkItem?.cancel()
        maxDurationWorkItem = nil

        stopAudioInputLocked()

        recognitionRequest?.endAudio()
        recognitionRequest = nil

        recognitionTask?.cancel()
        recognitionTask = nil

        activeSessionToken = nil
        activeCaptureId = nil
        isCancelling = false
        isFinishing = false
        latestTranscript = ""

        if let listenCall = pendingListenCall {
            pendingListenCall = nil
            if let fallbackText {
                listenCall.resolve(["text": fallbackText])
            }
        }
        if let finishCall = pendingFinishCall {
            pendingFinishCall = nil
            if let fallbackText {
                finishCall.resolve(["text": fallbackText])
            }
        }

        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)

        if emitIdle {
            emitSpeechEvent(["phase": "idle"])
        }
    }

    private func emitSpeechEvent(_ payload: [String: Any]) {
        DispatchQueue.main.async { [weak self] in
            self?.notifyListeners("speech", data: payload)
        }
    }
}
