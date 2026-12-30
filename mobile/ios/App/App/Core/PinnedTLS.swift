import CryptoKit
import Foundation
import Security

// MARK: - Constant-Time Comparison & Leaf Certificate Pinning

func constantTimeEqual(_ a: Data, _ b: Data) -> Bool {
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
        diff |= a[a.startIndex + i] ^ b[b.startIndex + i]
    }
    return diff == 0
}

/// Verifies a TLS server trust strictly by computing SHA-256 over the leaf
/// certificate's DER encoding and comparing in constant time against the
/// expected 64-character lowercase hexadecimal fingerprint.
func verifyPinnedSecTrust(_ trust: SecTrust, expectedFingerprintHex: String) -> Bool {
    guard isValidSha256Hex(expectedFingerprintHex),
          let expectedData = hexStringToData(expectedFingerprintHex),
          expectedData.count == 32
    else {
        return false
    }
    guard let chain = SecTrustCopyCertificateChain(trust) as? [SecCertificate],
          let leaf = chain.first
    else {
        return false
    }
    let derData = SecCertificateCopyData(leaf) as Data
    let actualData = Data(SHA256.hash(data: derData))
    return constantTimeEqual(actualData, expectedData)
}

// MARK: - Error Classification Walkers

func isPinMismatchError(_ error: Error?) -> Bool {
    guard let error else { return false }
    if error is PinMismatchError { return true }
    if let gw = error as? GatewayError {
        if gw.kind == "LAN_PIN_MISMATCH" { return true }
        if let underlying = gw.underlying, isPinMismatchError(underlying) { return true }
    }
    let nsError = error as NSError
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error,
       isPinMismatchError(underlying)
    {
        return true
    }
    if #available(iOS 14.5, macOS 11.3, *) {
        if let multiple = nsError.userInfo[NSMultipleUnderlyingErrorsKey] as? [Error] {
            for item in multiple where isPinMismatchError(item) {
                return true
            }
        }
    }
    return false
}

func isRelayAuthUnauthorizedError(_ error: Error?) -> Bool {
    guard let error else { return false }
    if let relayErr = error as? RelayAuthError {
        return relayErr.isUnauthorized
    }
    if let gw = error as? GatewayError {
        if gw.kind == "RELAY_AUTH_FAILED" { return true }
        if let underlying = gw.underlying, isRelayAuthUnauthorizedError(underlying) { return true }
    }
    let nsError = error as NSError
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error,
       isRelayAuthUnauthorizedError(underlying)
    {
        return true
    }
    if #available(iOS 14.5, macOS 11.3, *) {
        if let multiple = nsError.userInfo[NSMultipleUnderlyingErrorsKey] as? [Error] {
            for item in multiple where isRelayAuthUnauthorizedError(item) {
                return true
            }
        }
    }
    return false
}

// MARK: - Pinned URLSession Delegate

final class PinnedURLSessionDelegate: NSObject, URLSessionDelegate, URLSessionTaskDelegate, URLSessionWebSocketDelegate {
    private let expectedFingerprintHex: String
    private let onPinMismatch: (() -> Void)?
    private let onWebSocketOpen: ((URLSessionWebSocketTask, String?) -> Void)?
    private let onWebSocketClose: ((URLSessionWebSocketTask, URLSessionWebSocketTask.CloseCode, Data?) -> Void)?
    internal var onInvalidated: (() -> Void)?

    private let lock = NSLock()
    private var _sawPinMismatch = false

    var sawPinMismatch: Bool {
        lock.lock()
        defer { lock.unlock() }
        return _sawPinMismatch
    }

    init(
        expectedFingerprintHex: String,
        onPinMismatch: (() -> Void)? = nil,
        onWebSocketOpen: ((URLSessionWebSocketTask, String?) -> Void)? = nil,
        onWebSocketClose: ((URLSessionWebSocketTask, URLSessionWebSocketTask.CloseCode, Data?) -> Void)? = nil
    ) {
        self.expectedFingerprintHex = expectedFingerprintHex
        self.onPinMismatch = onPinMismatch
        self.onWebSocketOpen = onWebSocketOpen
        self.onWebSocketClose = onWebSocketClose
        super.init()
    }

    private func handleChallenge(
        _ challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        guard challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust else {
            // Fail closed on unexpected authentication challenges (no client certs or HTTP basic auth).
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        guard let trust = challenge.protectionSpace.serverTrust else {
            markPinMismatch()
            completionHandler(.cancelAuthenticationChallenge, nil)
            return
        }
        if verifyPinnedSecTrust(trust, expectedFingerprintHex: expectedFingerprintHex) {
            completionHandler(.useCredential, URLCredential(trust: trust))
        } else {
            markPinMismatch()
            completionHandler(.cancelAuthenticationChallenge, nil)
        }
    }

    private func markPinMismatch() {
        lock.lock()
        _sawPinMismatch = true
        lock.unlock()
        onPinMismatch?()
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleChallenge(challenge, completionHandler: completionHandler)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        handleChallenge(challenge, completionHandler: completionHandler)
    }

    /// Block all HTTP and HTTPS redirects (parity with OkHttp followRedirects(false)).
    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        onWebSocketOpen?(webSocketTask, `protocol`)
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        onWebSocketClose?(webSocketTask, closeCode, reason)
    }

    func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
        onInvalidated?()
    }
}
