import CryptoKit
import Darwin
import Foundation
import Network
import Security

// MARK: - DNS Resolution & Happy-Eyeballs Interleaving

private struct ResolvedRelayAddress {
    let ipString: String
    let isIPv6: Bool
}

private func resolveAndFilterRelayAddresses(
    host: String,
    port: Int,
    allowLoopback: Bool
) throws -> [String] {
    guard isValidRelayHost(host, allowLoopback: allowLoopback) else {
        throw GatewayError("INVALID_RELAY_HOST", "Disallowed relay host")
    }
    if isIpLiteral(host) {
        return [host]
    }

    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = SOCK_STREAM
    hints.ai_protocol = IPPROTO_TCP

    var resultPtr: UnsafeMutablePointer<addrinfo>?
    let status = Darwin.getaddrinfo(host, String(port), &hints, &resultPtr)
    guard status == 0, let first = resultPtr else {
        throw GatewayError("RELAY_DNS_FAILED", "Unable to resolve relay host \(host) (status=\(status))")
    }
    defer { Darwin.freeaddrinfo(first) }

    var sawAny = false
    var allowed: [ResolvedRelayAddress] = []
    var seenIPs = Set<String>()
    var cursor: UnsafeMutablePointer<addrinfo>? = first

    while let entry = cursor {
        defer { cursor = entry.pointee.ai_next }
        guard let sa = entry.pointee.ai_addr else { continue }
        sawAny = true
        guard isAllowedResolvedSockaddr(sa, allowLoopback: allowLoopback) else { continue }

        let family = Int32(sa.pointee.sa_family)
        if family == AF_INET {
            let sin = sa.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            let bytes = withUnsafeBytes(of: sin.sin_addr) { Array($0) }
            if bytes.count == 4 {
                let ip = "\(bytes[0]).\(bytes[1]).\(bytes[2]).\(bytes[3])"
                if seenIPs.insert(ip).inserted {
                    allowed.append(ResolvedRelayAddress(ipString: ip, isIPv6: false))
                }
            }
        } else if family == AF_INET6 {
            var sin6 = sa.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
            var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
            if Darwin.inet_ntop(AF_INET6, &sin6.sin6_addr, &buf, socklen_t(INET6_ADDRSTRLEN)) != nil {
                let ip = String(cString: buf)
                if seenIPs.insert(ip).inserted {
                    allowed.append(ResolvedRelayAddress(ipString: ip, isIPv6: true))
                }
            }
        }
    }

    if !sawAny {
        throw GatewayError("RELAY_DNS_FAILED", "No DNS records for relay host \(host)")
    }
    if allowed.isEmpty {
        throw GatewayError("RELAY_DISALLOWED_ADDRESS", "Relay host resolved to disallowed address")
    }

    return interleaveResolvedAddresses(allowed).map(\.ipString)
}

private func interleaveResolvedAddresses(_ addresses: [ResolvedRelayAddress]) -> [ResolvedRelayAddress] {
    guard addresses.count > 1 else { return addresses }
    let v6 = addresses.filter(\.isIPv6)
    let v4 = addresses.filter { !$0.isIPv6 }
    if v6.isEmpty || v4.isEmpty { return addresses }
    let firstIsV6 = addresses[0].isIPv6
    let primary = firstIsV6 ? v6 : v4
    let secondary = firstIsV6 ? v4 : v6
    var result: [ResolvedRelayAddress] = []
    result.reserveCapacity(addresses.count)
    let maxLen = max(primary.count, secondary.count)
    for i in 0..<maxLen {
        if i < primary.count { result.append(primary[i]) }
        if i < secondary.count { result.append(secondary[i]) }
    }
    return result
}

// MARK: - Thread-Safe Atomic Flag Helper

private final class AtomicFlag {
    private let lock = NSLock()
    private var value = false

    var isSet: Bool {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    func set() {
        lock.lock()
        value = true
        lock.unlock()
    }
}

// MARK: - Per-Connection Double-TLS Loopback Bridge

/// Bridges one local inner-TLS TCP connection (`clientFd`) from `URLSession` over an
/// outer pinned TLS 1.2+ `NWConnection` authenticated via the AR1 nonce/HMAC handshake.
/// All socket/source state transitions execute serially on `connQueue` to guarantee
/// balanced DispatchSource suspend/resume/cancel lifecycle and race-free fd closure.
private final class RelayConnectionBridge {
    private let id: UInt64
    private let endpoint: RelayEndpoint
    private let pairing: Bool
    private let connQueue: DispatchQueue
    private let verifyQueue: DispatchQueue
    private let onError: (Error) -> Void
    private let onReady: () -> Void
    private let onClosed: (UInt64) -> Void

    private var clientFd: Int32
    private var closed = false
    private var outerConnection: NWConnection?
    private var attemptTimer: DispatchWorkItem?
    private var handshakeTimer: DispatchWorkItem?
    private var handshakeBuffer = Data()

    // Full-duplex streaming sources & backpressure state (connQueue only).
    private var readSource: DispatchSourceRead?
    private var readSourceSuspended = false
    private var writeSource: DispatchSourceWrite?
    private var writeSourceSuspended = false
    private var activeSourceCount = 0
    private var pendingClientWrite = Data()
    private var pendingWriteCompletion: (() -> Void)?

    private var resolvedTargets: [String] = []
    private var currentTargetIndex = 0
    private var connectDeadline: DispatchTime = .now()
    private var lastConnectError: Error?

    init(
        id: UInt64,
        clientFd: Int32,
        endpoint: RelayEndpoint,
        pairing: Bool,
        onError: @escaping (Error) -> Void,
        onReady: @escaping () -> Void,
        onClosed: @escaping (UInt64) -> Void
    ) {
        self.id = id
        self.clientFd = clientFd
        self.endpoint = endpoint
        self.pairing = pairing
        self.connQueue = DispatchQueue(label: "local.deskduo.app.relay.bridge.\(id)", qos: .userInitiated)
        self.verifyQueue = DispatchQueue(label: "local.deskduo.app.relay.verify.\(id)", qos: .userInitiated)
        self.onError = onError
        self.onReady = onReady
        self.onClosed = onClosed
    }

    func start() {
        connQueue.async {
            guard !self.closed else { return }
            self.connectDeadline = DispatchTime.now() + RELAY_DEFAULT_CONNECT_TIMEOUT_SECONDS

            // Validate credentials before dialing outer TLS.
            if self.pairing {
                guard self.endpoint.pairId != nil, self.endpoint.pairSecret != nil else {
                    self.failAndTeardown(RelayAuthError(code: "missing_credentials", message: "Missing relay pair credentials"))
                    return
                }
            } else {
                guard self.endpoint.deviceId != nil, self.endpoint.deviceSecret != nil else {
                    self.failAndTeardown(RelayAuthError(code: "missing_credentials", message: "Missing relay device credentials"))
                    return
                }
            }

            let host = self.endpoint.host
            let port = self.endpoint.port
            let allowLoopback = self.endpoint.allowLoopback
            DispatchQueue.global(qos: .userInitiated).async {
                do {
                    let targets = try resolveAndFilterRelayAddresses(
                        host: host,
                        port: port,
                        allowLoopback: allowLoopback
                    )
                    self.connQueue.async {
                        guard !self.closed else { return }
                        self.resolvedTargets = targets
                        self.currentTargetIndex = 0
                        self.dialCurrentTarget()
                    }
                } catch {
                    self.connQueue.async {
                        self.failAndTeardown(error)
                    }
                }
            }
        }
    }

    func stop() {
        connQueue.async {
            self.teardown()
        }
    }

    // MARK: - Step 1: Outer TLS Dial (Pinned + ALPN + Multi-IP Fallback)

    private func dialCurrentTarget() {
        guard !closed else { return }
        guard currentTargetIndex < resolvedTargets.count else {
            failAndTeardown(lastConnectError ?? GatewayError("RELAY_CONNECT_FAILED", "Unable to connect to relay"))
            return
        }

        let now = DispatchTime.now()
        if now >= connectDeadline {
            failAndTeardown(lastConnectError ?? GatewayError("RELAY_TIMEOUT", "Relay TCP/TLS connect timed out"))
            return
        }

        let remainingSeconds = Double(connectDeadline.uptimeNanoseconds - now.uptimeNanoseconds) / 1_000_000_000.0
        let isLast = (currentTargetIndex == resolvedTargets.count - 1)
        let perAttemptCap = min(5.0, max(2.5, RELAY_DEFAULT_CONNECT_TIMEOUT_SECONDS / 2.0))
        let attemptSeconds = (resolvedTargets.count > 1 && !isLast)
            ? min(remainingSeconds, perAttemptCap)
            : remainingSeconds

        let targetIp = resolvedTargets[currentTargetIndex]
        guard let nwPort = NWEndpoint.Port(rawValue: UInt16(endpoint.port)) else {
            failAndTeardown(GatewayError("INVALID_RELAY", "Invalid relay port \(endpoint.port)"))
            return
        }

        let tlsOptions = NWProtocolTLS.Options()
        let secOptions = tlsOptions.securityProtocolOptions
        sec_protocol_options_set_min_tls_protocol_version(secOptions, .TLSv12)
        sec_protocol_options_add_tls_application_protocol(secOptions, RELAY_ALPN)
        if !isIpLiteral(endpoint.host) {
            sec_protocol_options_set_tls_server_name(secOptions, endpoint.host)
        }

        let expectedRelayPin = endpoint.fingerprint
        let outerPinMismatch = AtomicFlag()
        sec_protocol_options_set_verify_block(secOptions, { _, secTrust, completion in
            let trust = sec_trust_copy_ref(secTrust).takeRetainedValue()
            let ok = verifyPinnedSecTrust(trust, expectedFingerprintHex: expectedRelayPin)
            if !ok {
                outerPinMismatch.set()
            }
            completion(ok)
        }, verifyQueue)

        let tcpOptions = NWProtocolTCP.Options()
        tcpOptions.noDelay = true
        tcpOptions.enableKeepalive = true
        tcpOptions.keepaliveIdle = 30

        let parameters = NWParameters(tls: tlsOptions, tcp: tcpOptions)
        let connection = NWConnection(host: NWEndpoint.Host(targetIp), port: nwPort, using: parameters)
        self.outerConnection = connection

        let attemptIdx = currentTargetIndex
        let timer = DispatchWorkItem { [weak self, weak connection] in
            guard let self, !self.closed, self.outerConnection === connection else { return }
            self.attemptTimer = nil
            connection?.stateUpdateHandler = nil
            connection?.cancel()
            self.outerConnection = nil
            if outerPinMismatch.isSet {
                self.failAndTeardown(PinMismatchError("中继服务器证书指纹不符，连接已拒绝。"))
                return
            }
            self.lastConnectError = GatewayError("RELAY_TIMEOUT", "Relay connect attempt timed out")
            self.currentTargetIndex = attemptIdx + 1
            self.dialCurrentTarget()
        }
        self.attemptTimer?.cancel()
        self.attemptTimer = timer
        connQueue.asyncAfter(deadline: .now() + max(0.05, attemptSeconds), execute: timer)

        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection, !self.closed, self.outerConnection === connection else { return }
            switch state {
            case .ready:
                self.attemptTimer?.cancel()
                self.attemptTimer = nil
                if outerPinMismatch.isSet {
                    self.failAndTeardown(PinMismatchError("中继服务器证书指纹不符，连接已拒绝。"))
                    return
                }
                do {
                    if let tlsMeta = connection.metadata(definition: NWProtocolTLS.definition) as? NWProtocolTLS.Metadata {
                        let secMeta = tlsMeta.securityProtocolMetadata
                        if let cStr = sec_protocol_metadata_get_negotiated_protocol(secMeta) {
                            let negotiated = String(cString: cStr)
                            try verifyRelayNegotiatedAlpn(negotiated)
                        }
                    }
                } catch {
                    self.failAndTeardown(error)
                    return
                }
                self.beginAR1Handshake(connection: connection)

            case .failed(let nwError):
                self.attemptTimer?.cancel()
                self.attemptTimer = nil
                connection.stateUpdateHandler = nil
                connection.cancel()
                self.outerConnection = nil
                if outerPinMismatch.isSet {
                    self.failAndTeardown(PinMismatchError("中继服务器证书指纹不符，连接已拒绝。"))
                    return
                }
                self.lastConnectError = GatewayError("RELAY_CONNECT_FAILED", nwError.localizedDescription, nwError)
                self.currentTargetIndex = attemptIdx + 1
                self.dialCurrentTarget()

            case .waiting(let nwError):
                if outerPinMismatch.isSet {
                    self.attemptTimer?.cancel()
                    self.attemptTimer = nil
                    self.failAndTeardown(PinMismatchError("中继服务器证书指纹不符，连接已拒绝。"))
                    return
                }
                // On hard reachability/refusal errors, advance promptly to the next IP candidate.
                if case .posix(let code) = nwError,
                   code == .ECONNREFUSED || code == .EHOSTUNREACH || code == .ENETUNREACH || code == .ETIMEDOUT
                {
                    self.attemptTimer?.cancel()
                    self.attemptTimer = nil
                    connection.stateUpdateHandler = nil
                    connection.cancel()
                    self.outerConnection = nil
                    self.lastConnectError = GatewayError("RELAY_CONNECT_FAILED", nwError.localizedDescription, nwError)
                    self.currentTargetIndex = attemptIdx + 1
                    self.dialCurrentTarget()
                }

            case .cancelled:
                break

            default:
                break
            }
        }

        connection.start(queue: connQueue)
    }

    // MARK: - Step 2: AR1 Nonce/MAC Handshake (Preserving Post-Newline Remainder)

    private func beginAR1Handshake(connection: NWConnection) {
        guard !closed else { return }

        // Keep monitoring outer connection failures during handshake and streaming.
        connection.stateUpdateHandler = { [weak self, weak connection] state in
            guard let self, let connection, !self.closed, self.outerConnection === connection else { return }
            if case .failed(let nwError) = state {
                self.failAndTeardown(GatewayError("RELAY_IO", nwError.localizedDescription, nwError))
            }
        }

        // Step 2a: Read `AR1 NONCE <64hex>\n` (5s timeout).
        readHandshakeLine(connection: connection, timeoutSeconds: RELAY_HANDSHAKE_READ_TIMEOUT_SECONDS) { [weak self] result in
            guard let self, !self.closed else { return }
            switch result {
            case .failure(let error):
                self.failAndTeardown(error)
            case .success(let banner):
                if banner.hasPrefix("AR1 ERR ") {
                    let code = String(banner.dropFirst("AR1 ERR ".count)).trimmingCharacters(in: .whitespaces)
                    self.failAndTeardown(RelayAuthError(code: code))
                    return
                }
                let parts = banner.split(separator: " ", omittingEmptySubsequences: false)
                guard parts.count == 3, parts[0] == "AR1", parts[1] == "NONCE" else {
                    self.failAndTeardown(GatewayError("RELAY_HANDSHAKE_FAILED", "Invalid relay nonce banner"))
                    return
                }
                let nonceHex = String(parts[2])
                guard isValidSha256Hex(nonceHex) else {
                    self.failAndTeardown(GatewayError("RELAY_HANDSHAKE_FAILED", "Invalid relay nonce hex"))
                    return
                }

                // Step 2b: Send `AR1 PAIR/DEVICE <gatewayId> <subjectId> <mac>\n`.
                let role: String
                let subjectId: String
                let secret: String
                if self.pairing {
                    role = "PAIR"
                    guard let pid = self.endpoint.pairId, let psec = self.endpoint.pairSecret else {
                        self.failAndTeardown(RelayAuthError(code: "missing_credentials", message: "Missing relay pair credentials"))
                        return
                    }
                    subjectId = pid
                    secret = psec
                } else {
                    role = "DEVICE"
                    guard let did = self.endpoint.deviceId, let dsec = self.endpoint.deviceSecret else {
                        self.failAndTeardown(RelayAuthError(code: "missing_credentials", message: "Missing relay device credentials"))
                        return
                    }
                    subjectId = did
                    secret = dsec
                }

                let macHex = computeRelayMacHex(
                    role: role,
                    gatewayId: self.endpoint.gatewayId,
                    subjectId: subjectId,
                    nonceHex: nonceHex,
                    relayFingerprint: self.endpoint.fingerprint,
                    secret: secret
                )
                let authLine = "AR1 \(role) \(self.endpoint.gatewayId) \(subjectId) \(macHex)\n"
                connection.send(
                    content: Data(authLine.utf8),
                    contentContext: .defaultMessage,
                    isComplete: false,
                    completion: .contentProcessed { [weak self] sendError in
                        guard let self else { return }
                        self.connQueue.async {
                            guard !self.closed else { return }
                            if let sendError {
                                self.failAndTeardown(GatewayError("RELAY_HANDSHAKE_FAILED", sendError.localizedDescription, sendError))
                                return
                            }
                            // Step 2c: Wait for `AR1 OK STREAM\n` (10s rendezvous timeout).
                            self.readHandshakeLine(
                                connection: connection,
                                timeoutSeconds: RELAY_RENDEZVOUS_READ_TIMEOUT_SECONDS
                            ) { [weak self] replyResult in
                                guard let self, !self.closed else { return }
                                switch replyResult {
                                case .failure(let error):
                                    self.failAndTeardown(error)
                                case .success(let reply):
                                    if reply.hasPrefix("AR1 ERR ") {
                                        let code = String(reply.dropFirst("AR1 ERR ".count)).trimmingCharacters(in: .whitespaces)
                                        self.failAndTeardown(RelayAuthError(code: code))
                                        return
                                    }
                                    guard reply == "AR1 OK STREAM" else {
                                        self.failAndTeardown(GatewayError("RELAY_HANDSHAKE_FAILED", "Unexpected relay handshake reply"))
                                        return
                                    }
                                    self.onReady()
                                    self.startFullDuplexPump(connection: connection)
                                }
                            }
                        }
                    }
                )
            }
        }
    }

    private func extractHandshakeLineFromBuffer() -> Result<String?, Error> {
        let count = handshakeBuffer.count
        let start = handshakeBuffer.startIndex
        let scanLimit = min(count, RELAY_MAX_LINE_BYTES)
        for idx in 0..<scanLimit {
            let byte = handshakeBuffer[start + idx]
            if byte == 0x0A { // '\n'
                let lineData = handshakeBuffer.subdata(in: start..<(start + idx))
                let nextIndex = idx + 1
                if nextIndex < count {
                    handshakeBuffer = handshakeBuffer.subdata(in: (start + nextIndex)..<(start + count))
                } else {
                    handshakeBuffer.removeAll(keepingCapacity: false)
                }
                return .success(String(decoding: lineData, as: UTF8.self))
            }
            // Reject CR (0x0D) and any non-printable ASCII control byte before '\n'.
            if byte == 0x0D || byte < 0x20 || byte > 0x7E {
                return .failure(GatewayError("RELAY_HANDSHAKE_FAILED", "Invalid control byte in relay handshake"))
            }
        }
        if count >= RELAY_MAX_LINE_BYTES {
            return .failure(GatewayError("RELAY_HANDSHAKE_FAILED", "Relay handshake line exceeds limit"))
        }
        return .success(nil)
    }

    private final class HandshakeReadState {
        var settled = false
    }

    private func readHandshakeLine(
        connection: NWConnection,
        timeoutSeconds: TimeInterval,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        switch extractHandshakeLineFromBuffer() {
        case .failure(let error):
            completion(.failure(error))
            return
        case .success(let line?):
            completion(.success(line))
            return
        case .success(nil):
            break
        }

        let readState = HandshakeReadState()
        let timer = DispatchWorkItem { [weak self] in
            guard let self, !self.closed, !readState.settled else { return }
            readState.settled = true
            self.handshakeTimer = nil
            completion(.failure(GatewayError("RELAY_HANDSHAKE_TIMEOUT", "Relay handshake read timed out")))
        }
        handshakeTimer?.cancel()
        handshakeTimer = timer
        connQueue.asyncAfter(deadline: .now() + timeoutSeconds, execute: timer)

        receiveHandshakeChunk(connection: connection, readState: readState, completion: completion)
    }

    private func receiveHandshakeChunk(
        connection: NWConnection,
        readState: HandshakeReadState,
        completion: @escaping (Result<String, Error>) -> Void
    ) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: RELAY_MAX_LINE_BYTES) { [weak self] data, _, isComplete, nwError in
            guard let self else { return }
            self.connQueue.async {
                guard !self.closed, !readState.settled else { return }
                if let data, !data.isEmpty {
                    self.handshakeBuffer.append(data)
                    switch self.extractHandshakeLineFromBuffer() {
                    case .failure(let err):
                        readState.settled = true
                        self.handshakeTimer?.cancel()
                        self.handshakeTimer = nil
                        completion(.failure(err))
                        return
                    case .success(let line?):
                        readState.settled = true
                        self.handshakeTimer?.cancel()
                        self.handshakeTimer = nil
                        completion(.success(line))
                        return
                    case .success(nil):
                        break
                    }
                }
                if let nwError {
                    readState.settled = true
                    self.handshakeTimer?.cancel()
                    self.handshakeTimer = nil
                    completion(.failure(GatewayError("RELAY_HANDSHAKE_FAILED", nwError.localizedDescription, nwError)))
                    return
                }
                if isComplete {
                    readState.settled = true
                    self.handshakeTimer?.cancel()
                    self.handshakeTimer = nil
                    completion(.failure(GatewayError("RELAY_HANDSHAKE_EOF", "Relay closed stream during handshake")))
                    return
                }
                self.receiveHandshakeChunk(connection: connection, readState: readState, completion: completion)
            }
        }
    }

    // MARK: - Step 3: Full-Duplex Raw Stream Pump

    private func startFullDuplexPump(connection: NWConnection) {
        guard !closed, clientFd >= 0 else { return }

        // 1. Start upstream pump: local clientFd (inner TLS bytes) -> outer NWConnection.
        let src = DispatchSource.makeReadSource(fileDescriptor: clientFd, queue: connQueue)
        self.readSource = src
        self.readSourceSuspended = false
        self.activeSourceCount += 1

        src.setEventHandler { [weak self, weak connection] in
            guard let self, let connection, !self.closed, self.clientFd >= 0 else { return }
            var buffer = [UInt8](repeating: 0, count: 32_768)
            let n = Darwin.read(self.clientFd, &buffer, buffer.count)
            if n > 0 {
                // Backpressure: pause local reads until outer NWConnection processes this chunk.
                if let rs = self.readSource, !self.readSourceSuspended {
                    rs.suspend()
                    self.readSourceSuspended = true
                }
                let payload = Data(bytes: buffer, count: n)
                connection.send(
                    content: payload,
                    contentContext: .defaultMessage,
                    isComplete: false,
                    completion: .contentProcessed { [weak self] sendError in
                        guard let self else { return }
                        self.connQueue.async {
                            guard !self.closed else { return }
                            if sendError != nil {
                                self.teardown()
                                return
                            }
                            if let rs = self.readSource, self.readSourceSuspended {
                                self.readSourceSuspended = false
                                rs.resume()
                            }
                        }
                    }
                )
            } else if n == 0 {
                // Local client sent EOF (FIN). Propagate half-close upstream.
                if let rs = self.readSource, !self.readSourceSuspended {
                    rs.suspend()
                    self.readSourceSuspended = true
                }
                connection.send(content: nil, contentContext: .defaultMessage, isComplete: true, completion: .idempotent)
            } else {
                let err = errno
                if err == EAGAIN || err == EWOULDBLOCK || err == EINTR {
                    return
                }
                self.teardown()
            }
        }

        src.setCancelHandler { [weak self] in
            guard let self else { return }
            self.activeSourceCount -= 1
            self.closeClientFdIfReady()
        }

        src.resume()

        // 2. Start downstream pump: flush any post-newline buffered remainder bytes first!
        let remainder = handshakeBuffer
        handshakeBuffer.removeAll(keepingCapacity: false)
        if !remainder.isEmpty {
            writeToClientFd(remainder) { [weak self, weak connection] in
                guard let self, let connection, !self.closed else { return }
                self.pumpDownstream(connection: connection)
            }
        } else {
            pumpDownstream(connection: connection)
        }
    }

    private func pumpDownstream(connection: NWConnection) {
        guard !closed else { return }
        connection.receive(minimumIncompleteLength: 1, maximumLength: 32_768) { [weak self, weak connection] data, _, isComplete, nwError in
            guard let self, let connection else { return }
            self.connQueue.async {
                guard !self.closed else { return }
                let handleAfterWrite = { [weak self, weak connection] in
                    guard let self, let connection, !self.closed else { return }
                    if nwError != nil || isComplete {
                        if self.clientFd >= 0 {
                            _ = Darwin.shutdown(self.clientFd, SHUT_WR)
                        }
                        self.teardown()
                    } else {
                        self.pumpDownstream(connection: connection)
                    }
                }
                if let data, !data.isEmpty {
                    self.writeToClientFd(data, completion: handleAfterWrite)
                } else {
                    handleAfterWrite()
                }
            }
        }
    }

    /// Writes `data` to the non-blocking `clientFd` completely, installing a `DispatchSourceWrite`
    /// only if the loopback kernel send buffer returns `EAGAIN` / `EWOULDBLOCK`.
    private func writeToClientFd(_ data: Data, completion: @escaping () -> Void) {
        guard !closed, clientFd >= 0 else { return }
        var offset = 0
        let total = data.count
        let writeOutcome: Int = data.withUnsafeBytes { rawBuf -> Int in
            guard let basePtr = rawBuf.baseAddress else { return 0 }
            while offset < total {
                let written = Darwin.write(self.clientFd, basePtr.advanced(by: offset), total - offset)
                if written > 0 {
                    offset += written
                } else if written < 0 {
                    let err = errno
                    if err == EINTR { continue }
                    if err == EAGAIN || err == EWOULDBLOCK { return 1 } // Would block
                    return -1 // Fatal socket error
                } else {
                    return -1
                }
            }
            return 0
        }

        if writeOutcome == 0 {
            completion()
            return
        }
        if writeOutcome < 0 {
            teardown()
            return
        }

        // Kernel send buffer full; defer remaining bytes to DispatchSourceWrite.
        let start = data.startIndex
        pendingClientWrite = data.subdata(in: (start + offset)..<(start + total))
        pendingWriteCompletion = completion
        ensureWriteSourceArmed()
    }

    private func ensureWriteSourceArmed() {
        guard !closed, clientFd >= 0 else { return }
        if let ws = writeSource {
            if writeSourceSuspended {
                writeSourceSuspended = false
                ws.resume()
            }
            return
        }

        let ws = DispatchSource.makeWriteSource(fileDescriptor: clientFd, queue: connQueue)
        self.writeSource = ws
        self.writeSourceSuspended = false
        self.activeSourceCount += 1

        ws.setEventHandler { [weak self] in
            guard let self, !self.closed, self.clientFd >= 0 else { return }
            guard !self.pendingClientWrite.isEmpty else {
                if let source = self.writeSource, !self.writeSourceSuspended {
                    source.suspend()
                    self.writeSourceSuspended = true
                }
                return
            }
            var offset = 0
            let total = self.pendingClientWrite.count
            let outcome: Int = self.pendingClientWrite.withUnsafeBytes { rawBuf -> Int in
                guard let basePtr = rawBuf.baseAddress else { return 0 }
                while offset < total {
                    let written = Darwin.write(self.clientFd, basePtr.advanced(by: offset), total - offset)
                    if written > 0 {
                        offset += written
                    } else if written < 0 {
                        let err = errno
                        if err == EINTR { continue }
                        if err == EAGAIN || err == EWOULDBLOCK { return 1 }
                        return -1
                    } else {
                        return -1
                    }
                }
                return 0
            }

            if outcome < 0 {
                self.teardown()
                return
            }
            if offset >= total {
                self.pendingClientWrite.removeAll(keepingCapacity: false)
                if let source = self.writeSource, !self.writeSourceSuspended {
                    source.suspend()
                    self.writeSourceSuspended = true
                }
                let done = self.pendingWriteCompletion
                self.pendingWriteCompletion = nil
                done?()
            } else if offset > 0 {
                let start = self.pendingClientWrite.startIndex
                self.pendingClientWrite = self.pendingClientWrite.subdata(in: (start + offset)..<(start + total))
            }
        }

        ws.setCancelHandler { [weak self] in
            guard let self else { return }
            self.activeSourceCount -= 1
            self.closeClientFdIfReady()
        }

        ws.resume()
    }

    // MARK: - Safe Teardown

    private func failAndTeardown(_ error: Error) {
        guard !closed else { return }
        onError(error)
        teardown()
    }

    private func teardown() {
        guard !closed else { return }
        closed = true

        attemptTimer?.cancel()
        attemptTimer = nil
        handshakeTimer?.cancel()
        handshakeTimer = nil
        pendingWriteCompletion = nil
        pendingClientWrite.removeAll(keepingCapacity: false)

        if let outer = outerConnection {
            outer.stateUpdateHandler = nil
            outer.cancel()
            outerConnection = nil
        }

        if let rs = readSource {
            readSource = nil
            if readSourceSuspended {
                readSourceSuspended = false
                rs.resume()
            }
            rs.cancel()
        }

        if let ws = writeSource {
            writeSource = nil
            if writeSourceSuspended {
                writeSourceSuspended = false
                ws.resume()
            }
            ws.cancel()
        }

        closeClientFdIfReady()
        onClosed(id)
    }

    private func closeClientFdIfReady() {
        if closed && activeSourceCount == 0 && clientFd >= 0 {
            Darwin.close(clientFd)
            clientFd = -1
        }
    }
}

// MARK: - RelayLoopbackTunnel

/// Loopback TCP proxy strictly bound to `127.0.0.1:0` that allows iOS `URLSession`
/// (HTTPS + WebSocket) to layer its inner leaf-pinned TLS connection directly over
/// an outer leaf-pinned TLS 1.2+ + AR1 authenticated relay stream.
final class RelayLoopbackTunnel {
    let endpoint: RelayEndpoint
    let pairing: Bool
    let localPort: UInt16

    var localOriginURL: URL {
        URL(string: "https://127.0.0.1:\(localPort)")!
    }

    private let stateLock = NSLock()
    private let acceptQueue: DispatchQueue
    private var listenFd: Int32
    private var acceptSource: DispatchSourceRead?
    private var stopped = false
    private var nextBridgeId: UInt64 = 1
    private var activeBridges: [UInt64: RelayConnectionBridge] = [:]
    private var _lastRelayError: Error?

    var lastRelayError: Error? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return _lastRelayError
    }

    init(endpoint: RelayEndpoint, pairing: Bool = false) throws {
        try endpoint.validate()
        guard isValidRelayHost(endpoint.host, allowLoopback: endpoint.allowLoopback) else {
            throw GatewayError("INVALID_RELAY_HOST", "Disallowed relay host")
        }
        if pairing {
            guard endpoint.pairId != nil, endpoint.pairSecret != nil else {
                throw RelayAuthError(code: "missing_credentials", message: "Missing relay pair credentials")
            }
        } else {
            guard endpoint.deviceId != nil, endpoint.deviceSecret != nil else {
                throw RelayAuthError(code: "missing_credentials", message: "Missing relay device credentials")
            }
        }

        let fd = Darwin.socket(AF_INET, SOCK_STREAM, IPPROTO_TCP)
        guard fd >= 0 else {
            throw GatewayError("RELAY_TUNNEL_BIND_FAILED", "Unable to create loopback socket (errno=\(errno))")
        }

        var one: Int32 = 1
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, socklen_t(MemoryLayout<Int32>.size))
        _ = Darwin.setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        let flags = Darwin.fcntl(fd, F_GETFL, 0)
        if flags >= 0 {
            _ = Darwin.fcntl(fd, F_SETFL, flags | O_NONBLOCK)
        }

        var addr = sockaddr_in()
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = UInt16(0).bigEndian
        // Strictly bind 127.0.0.1 (INADDR_LOOPBACK) — never expose on 0.0.0.0.
        addr.sin_addr = in_addr(s_addr: UInt32(0x7F00_0001).bigEndian)

        let bindStatus = withUnsafePointer(to: &addr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.bind(fd, saPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bindStatus == 0 else {
            let err = errno
            Darwin.close(fd)
            throw GatewayError("RELAY_TUNNEL_BIND_FAILED", "Failed to bind 127.0.0.1:0 (errno=\(err))")
        }

        guard Darwin.listen(fd, 16) == 0 else {
            let err = errno
            Darwin.close(fd)
            throw GatewayError("RELAY_TUNNEL_BIND_FAILED", "Failed to listen on loopback socket (errno=\(err))")
        }

        var boundAddr = sockaddr_in()
        var boundLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let nameStatus = withUnsafeMutablePointer(to: &boundAddr) { ptr -> Int32 in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { saPtr in
                Darwin.getsockname(fd, saPtr, &boundLen)
            }
        }
        guard nameStatus == 0 else {
            let err = errno
            Darwin.close(fd)
            throw GatewayError("RELAY_TUNNEL_BIND_FAILED", "Failed to query bound loopback port (errno=\(err))")
        }

        let assignedPort = UInt16(bigEndian: boundAddr.sin_port)
        guard assignedPort > 0 else {
            Darwin.close(fd)
            throw GatewayError("RELAY_TUNNEL_BIND_FAILED", "OS assigned invalid loopback port 0")
        }

        self.endpoint = endpoint
        self.pairing = pairing
        self.localPort = assignedPort
        self.listenFd = fd
        self.acceptQueue = DispatchQueue(label: "local.deskduo.app.relay.accept.\(assignedPort)", qos: .userInitiated)

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: acceptQueue)
        self.acceptSource = source

        source.setEventHandler { [weak self] in
            self?.acceptPendingConnections()
        }

        source.setCancelHandler { [weak self] in
            guard let self else { return }
            self.stateLock.lock()
            let fdToClose = self.listenFd
            self.listenFd = -1
            self.stateLock.unlock()
            if fdToClose >= 0 {
                Darwin.close(fdToClose)
            }
        }

        source.resume()
    }

    deinit {
        stop()
    }

    private func acceptPendingConnections() {
        while true {
            stateLock.lock()
            let fd = listenFd
            let isStopped = stopped
            stateLock.unlock()
            if isStopped || fd < 0 { return }

            let clientFd = Darwin.accept(fd, nil, nil)
            if clientFd < 0 {
                let err = errno
                if err == EINTR { continue }
                // EAGAIN / EWOULDBLOCK or socket closed.
                return
            }

            var one: Int32 = 1
            _ = Darwin.setsockopt(clientFd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
            _ = Darwin.setsockopt(clientFd, IPPROTO_TCP, TCP_NODELAY, &one, socklen_t(MemoryLayout<Int32>.size))
            let cFlags = Darwin.fcntl(clientFd, F_GETFL, 0)
            if cFlags >= 0 {
                _ = Darwin.fcntl(clientFd, F_SETFL, cFlags | O_NONBLOCK)
            }

            stateLock.lock()
            if stopped {
                stateLock.unlock()
                Darwin.close(clientFd)
                return
            }
            let bridgeId = nextBridgeId
            nextBridgeId += 1
            let bridge = RelayConnectionBridge(
                id: bridgeId,
                clientFd: clientFd,
                endpoint: endpoint,
                pairing: pairing,
                onError: { [weak self] error in
                    guard let self else { return }
                    self.stateLock.lock()
                    self._lastRelayError = error
                    self.stateLock.unlock()
                },
                onReady: { [weak self] in
                    guard let self else { return }
                    self.stateLock.lock()
                    self._lastRelayError = nil
                    self.stateLock.unlock()
                },
                onClosed: { [weak self] closedId in
                    guard let self else { return }
                    self.stateLock.lock()
                    self.activeBridges.removeValue(forKey: closedId)
                    self.stateLock.unlock()
                }
            )
            activeBridges[bridgeId] = bridge
            stateLock.unlock()

            bridge.start()
        }
    }

    func stop() {
        stateLock.lock()
        if stopped {
            stateLock.unlock()
            return
        }
        stopped = true
        let source = acceptSource
        acceptSource = nil
        let bridges = Array(activeBridges.values)
        activeBridges.removeAll()
        stateLock.unlock()

        source?.cancel()
        for bridge in bridges {
            bridge.stop()
        }
    }
}

// MARK: - PhoneNetworkClient

final class PhoneNetworkClient {
    struct PreparedRoute {
        let url: URL
        let session: URLSession
        let delegate: PinnedURLSessionDelegate
        let tunnel: RelayLoopbackTunnel?

        func checkError(_ error: Error) -> Error {
            if delegate.sawPinMismatch {
                return PinMismatchError()
            }
            if isPinMismatchError(error) {
                return error
            }
            if let relayErr = tunnel?.lastRelayError {
                if isPinMismatchError(relayErr) {
                    return relayErr
                }
                if relayErr is RelayAuthError || isRelayAuthUnauthorizedError(relayErr) {
                    return relayErr
                }
                let nsErr = error as NSError
                if nsErr.domain == NSURLErrorDomain {
                    switch nsErr.code {
                    case NSURLErrorNetworkConnectionLost,
                         NSURLErrorCannotConnectToHost,
                         NSURLErrorSecureConnectionFailed,
                         NSURLErrorCannotLoadFromNetwork,
                         NSURLErrorTimedOut:
                        return relayErr
                    default:
                        break
                    }
                }
            }
            return error
        }

        func invalidate() {
            session.finishTasksAndInvalidate()
        }
    }

    private struct TunnelCacheKey: Hashable {
        let relayId: String
        let host: String
        let port: Int
        let fingerprint: String
        let gatewayId: String
        let subjectId: String?
        let secretHash: String?
        let pairing: Bool
        let allowLoopback: Bool
    }

    private static let maxCachedTunnels = 16

    private let lock = NSLock()
    private let currentSession: (() -> GatewaySession?)?
    private let onAccessNotice: ((GatewaySession, String) -> Void)?
    private let localNetworkAvailable: () -> Bool

    private var tunnelOrder: [TunnelCacheKey] = []
    private var tunnels: [TunnelCacheKey: RelayLoopbackTunnel] = [:]
    private var activeSessions: [ObjectIdentifier: URLSession] = [:]

    init(
        currentSession: (() -> GatewaySession?)? = nil,
        onAccessNotice: ((GatewaySession, String) -> Void)? = nil,
        localNetworkAvailable: @escaping () -> Bool = { true }
    ) {
        self.currentSession = currentSession
        self.onAccessNotice = onAccessNotice
        self.localNetworkAvailable = localNetworkAvailable
    }

    deinit {
        evictAll()
    }

    func prepare(
        session: GatewaySession,
        path: String,
        queryItems: [URLQueryItem]? = nil,
        schemeOverride: String? = nil,
        timeoutSeconds: TimeInterval = 35,
        pairing: Bool? = nil,
        policyOnly: Bool = false
    ) throws -> PreparedRoute {
        try requireSecurePhoneSession(session)
        guard let fingerprint = session.fingerprint, isValidSha256Hex(fingerprint) else {
            throw PairingUpgradeRequiredError()
        }

        let kind = session.routeKind
        guard session.routeMode.allows(kind) && (policyOnly || session.allowsRoute(kind)) else {
            throw GatewayError("ROUTE_DISABLED", "Route disabled")
        }
        if kind == .lan && !localNetworkAvailable() {
            throw URLError(.networkConnectionLost)
        }

        let normalizedPath: String
        if path.isEmpty {
            normalizedPath = "/"
        } else if path.hasPrefix("/") {
            normalizedPath = path
        } else {
            normalizedPath = "/\(path)"
        }

        if policyOnly {
            guard normalizedPath == "/api/app/routes", (queryItems == nil || queryItems!.isEmpty) else {
                throw GatewayError("ROUTE_POLICY_ONLY", "Only route synchronization permitted")
            }
        }

        let isPairingRequest = (pairing == true)
            || (session.cookie.isEmpty && (normalizedPath == "/health" || normalizedPath == "/api/app/pair"))

        if let active = currentSession?() {
            if !isPairingRequest && active.fingerprint != fingerprint {
                throw GatewayError("PAIRING_CHANGED", "Pairing changed")
            }
            if active.fingerprint == fingerprint {
                if !active.routeMode.allows(kind)
                    || (!isPairingRequest && !policyOnly && !active.allowsRoute(kind))
                {
                    throw GatewayError("ROUTE_DISABLED", "Route disabled")
                }
            }
        }

        let baseURL: URL
        var selectedTunnel: RelayLoopbackTunnel? = nil

        switch kind {
        case .lan:
            guard let lanRaw = session.lanRoute,
                  let lanURL = URL(string: lanRaw),
                  lanURL.scheme?.lowercased() == "https",
                  let host = lanURL.host,
                  isPrivateIp(host)
            else {
                throw GatewayError("INVALID_ROUTE", "Invalid LAN route")
            }
            baseURL = lanURL

        case .tailscale:
            let originRaw = session.tailnetOrigin ?? session.origin
            guard let originURL = URL(string: originRaw),
                  originURL.scheme?.lowercased() == "https",
                  let host = originURL.host,
                  isMagicDns(host) || isTailnetIp(host)
            else {
                throw GatewayError("INVALID_ROUTE", "Invalid Tailnet route")
            }
            if session.useFallback, let fallback = session.fallbackIp, isTailnetIp(fallback) {
                var comps = URLComponents(url: originURL, resolvingAgainstBaseURL: false)
                comps?.host = fallback
                guard let fallbackURL = comps?.url else {
                    throw GatewayError("INVALID_ROUTE", "Failed to build Tailnet fallback URL")
                }
                baseURL = fallbackURL
            } else {
                baseURL = originURL
            }

        case .relay:
            guard let relay = session.relayRoute else {
                throw GatewayError("INVALID_ROUTE", "Missing relay route")
            }
            let isRelayPairing = pairing ?? (relay.deviceId == nil && relay.pairId != nil)
            if isRelayPairing && normalizedPath != "/health" && normalizedPath != "/api/app/pair" {
                throw GatewayError(
                    "PAIRING_RELAY_RESTRICTED",
                    "Pairing relay tunnel permits only /health and /api/app/pair"
                )
            }
            let tunnel = try cachedTunnel(for: relay, pairing: isRelayPairing)
            selectedTunnel = tunnel
            baseURL = tunnel.localOriginURL
        }

        guard var components = URLComponents(url: baseURL, resolvingAgainstBaseURL: false) else {
            throw GatewayError("INVALID_ROUTE", "Unable to decompose route URL")
        }
        if let schemeOverride, !schemeOverride.isEmpty {
            components.scheme = schemeOverride
        }
        components.path = normalizedPath
        if let queryItems, !queryItems.isEmpty {
            components.queryItems = queryItems
        }
        guard let targetURL = components.url else {
            throw GatewayError("INVALID_ROUTE", "Unable to construct target URL")
        }

        let config = makePinnedConfiguration(timeoutSeconds: timeoutSeconds)
        let delegate = PinnedURLSessionDelegate(expectedFingerprintHex: fingerprint)
        let urlSession = URLSession(configuration: config, delegate: delegate, delegateQueue: nil)
        let sessionId = ObjectIdentifier(urlSession)

        delegate.onInvalidated = { [weak self] in
            guard let self else { return }
            self.lock.lock()
            self.activeSessions.removeValue(forKey: sessionId)
            self.lock.unlock()
        }

        lock.lock()
        activeSessions[sessionId] = urlSession
        lock.unlock()

        return PreparedRoute(
            url: targetURL,
            session: urlSession,
            delegate: delegate,
            tunnel: selectedTunnel
        )
    }

    func tunnel(for endpoint: RelayEndpoint, pairing: Bool) throws -> RelayLoopbackTunnel {
        try cachedTunnel(for: endpoint, pairing: pairing)
    }

    func makePinnedConfiguration(timeoutSeconds: TimeInterval = 35) -> URLSessionConfiguration {
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieAcceptPolicy = .never
        config.httpCookieStorage = nil
        config.urlCache = nil
        config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
        config.timeoutIntervalForRequest = timeoutSeconds
        config.timeoutIntervalForResource = max(timeoutSeconds, 60)
        config.waitsForConnectivity = false
        config.connectionProxyDictionary = [:]
        return config
    }

    func notifyAccessIfNeeded(session: GatewaySession, statusCode: Int, bodyData: Data?) {
        guard let onAccessNotice,
              let notice = phoneAccessNotice(statusCode: statusCode, bodyData: bodyData)
        else {
            return
        }
        let target = currentSession?() ?? session
        onAccessNotice(target, notice)
    }

    func evictAll() {
        lock.lock()
        let sessionsToCancel = Array(activeSessions.values)
        activeSessions.removeAll()
        let tunnelsToStop = Array(tunnels.values)
        tunnels.removeAll()
        tunnelOrder.removeAll()
        lock.unlock()

        for session in sessionsToCancel {
            session.invalidateAndCancel()
        }
        for tunnel in tunnelsToStop {
            tunnel.stop()
        }
    }

    private func cachedTunnel(for relay: RelayEndpoint, pairing: Bool) throws -> RelayLoopbackTunnel {
        let subjectId = pairing ? relay.pairId : relay.deviceId
        let rawSecret = pairing ? relay.pairSecret : relay.deviceSecret
        let secretHash = rawSecret.map { secret -> String in
            let digest = SHA256.hash(data: Data("ar-key-v1|\(secret)".utf8))
            return dataToLowercaseHex(Data(digest))
        }
        let key = TunnelCacheKey(
            relayId: relay.id,
            host: relay.host,
            port: relay.port,
            fingerprint: relay.fingerprint,
            gatewayId: relay.gatewayId,
            subjectId: subjectId,
            secretHash: secretHash,
            pairing: pairing,
            allowLoopback: relay.allowLoopback
        )

        lock.lock()
        if let existing = tunnels[key] {
            if let idx = tunnelOrder.firstIndex(of: key) {
                tunnelOrder.remove(at: idx)
            }
            tunnelOrder.append(key)
            lock.unlock()
            return existing
        }
        lock.unlock()

        let created = try RelayLoopbackTunnel(endpoint: relay, pairing: pairing)
        var evictedTunnel: RelayLoopbackTunnel?

        lock.lock()
        if let existing = tunnels[key] {
            lock.unlock()
            created.stop()
            return existing
        }
        tunnels[key] = created
        tunnelOrder.append(key)
        if tunnelOrder.count > Self.maxCachedTunnels {
            let oldestKey = tunnelOrder.removeFirst()
            evictedTunnel = tunnels.removeValue(forKey: oldestKey)
        }
        lock.unlock()

        evictedTunnel?.stop()
        return created
    }
}
