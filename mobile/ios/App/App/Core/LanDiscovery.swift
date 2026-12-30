import Foundation
import Network

let AGENTRELAY_MDNS_SERVICE_TYPE = "_agentrelay._tcp"

/// Validates a discovered mDNS service record against the paired gateway's
/// expected certificate fingerprint and returns a candidate private-IP HTTPS origin.
func parseDiscoveredLanUrl(
    serviceName: String,
    txtFp: String?,
    host: String?,
    port: Int,
    expectedFingerprint: String?
) -> String? {
    guard let expectedFingerprint, isValidSha256Hex(expectedFingerprint) else { return nil }
    let normalizedTxt = txtFp?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let matchesTxt = normalizedTxt != nil
        && normalizedTxt!.count >= 12
        && expectedFingerprint.hasPrefix(normalizedTxt!)
    let expectedName = "agentrelay-" + expectedFingerprint.prefix(12)
    let loweredServiceName = serviceName.lowercased()
    let matchesName = loweredServiceName == expectedName
        || loweredServiceName.hasPrefix("\(expectedName) ")
    guard matchesTxt || matchesName else { return nil }
    guard let host, isPrivateIp(host), (1...65535).contains(port) else { return nil }
    return "https://\(host):\(port)"
}

/// Bounded, battery-safe Bonjour/mDNS discovery helper using Apple's `Network.framework`
/// (`NWBrowser`) for finding the paired AgentRelay desktop on local Wi-Fi without Tailscale.
/// Discovery only announces candidate private IPv4 origins; authenticity is strictly enforced
/// by leaf-certificate SHA-256 pinning during the TLS handshake.
final class LanDiscovery: @unchecked Sendable {
    init() {}

    /// Synchronously discovers matching local gateway HTTPS URLs within `timeoutMs`.
    /// Must be called off the main thread when used synchronously.
    func discoverMatchingUrls(expectedFingerprint: String, timeoutMs: Int64 = 2_400) -> [String] {
        guard isValidSha256Hex(expectedFingerprint), timeoutMs > 0 else { return [] }

        let queue = DispatchQueue(label: "local.deskduo.app.landiscovery", qos: .userInitiated)
        let semaphore = DispatchSemaphore(value: 0)
        let state = DiscoveryState()

        let params = NWParameters()
        params.includePeerToPeer = false
        let browser = NWBrowser(
            for: .bonjourWithTXTRecord(type: AGENTRELAY_MDNS_SERVICE_TYPE, domain: "local."),
            using: params
        )
        let fpPrefix = String(expectedFingerprint.prefix(12))

        browser.stateUpdateHandler = { browserState in
            if case .failed = browserState {
                state.signalOnce(semaphore)
            }
        }

        browser.browseResultsChangedHandler = { results, _ in
            guard !state.isFinished else { return }
            for result in results {
                guard case .service(let serviceName, _, _, _) = result.endpoint else { continue }
                let lowerName = serviceName.lowercased()
                if lowerName.hasPrefix("agentrelay-") && !lowerName.contains(fpPrefix) {
                    continue
                }
                let txtFp: String?
                if case .bonjour(let txtRecord) = result.metadata {
                    txtFp = txtRecord["fp"]
                } else {
                    txtFp = nil
                }
                if !state.markResolving(serviceName) {
                    continue
                }
                self.resolveEndpointIPv4(
                    endpoint: result.endpoint,
                    serviceName: serviceName,
                    txtFp: txtFp,
                    expectedFingerprint: expectedFingerprint,
                    queue: queue,
                    state: state,
                    semaphore: semaphore
                )
            }
        }

        browser.start(queue: queue)
        let timeout = DispatchTime.now() + .milliseconds(Int(min(timeoutMs, Int64(Int.max))))
        _ = semaphore.wait(timeout: timeout)

        state.finishAndCleanup(browser: browser, queue: queue)
        return state.snapshotUrls()
    }

    /// Async wrapper over `discoverMatchingUrls` executed on a background queue.
    func discoverMatchingUrlsAsync(expectedFingerprint: String, timeoutMs: Int64 = 2_400) async -> [String] {
        await withCheckedContinuation { continuation in
            DispatchQueue.global(qos: .userInitiated).async {
                let urls = self.discoverMatchingUrls(
                    expectedFingerprint: expectedFingerprint,
                    timeoutMs: timeoutMs
                )
                continuation.resume(returning: urls)
            }
        }
    }

    private func resolveEndpointIPv4(
        endpoint: NWEndpoint,
        serviceName: String,
        txtFp: String?,
        expectedFingerprint: String,
        queue: DispatchQueue,
        state: DiscoveryState,
        semaphore: DispatchSemaphore
    ) {
        let tcpParams = NWParameters.tcp
        if let ipOptions = tcpParams.defaultProtocolStack.internetProtocol as? NWProtocolIP.Options {
            ipOptions.version = .v4
        }
        let connection = NWConnection(to: endpoint, using: tcpParams)
        guard state.trackConnection(connection) else {
            connection.cancel()
            return
        }
        connection.stateUpdateHandler = { [weak connection] connState in
            guard let connection else { return }
            switch connState {
            case .ready:
                if let remote = connection.currentPath?.remoteEndpoint,
                   case .hostPort(let host, let nwPort) = remote,
                   case .ipv4(let ipv4Addr) = host
                {
                    let raw = ipv4Addr.rawValue
                    if raw.count == 4 {
                        let hostStr = "\(raw[raw.startIndex]).\(raw[raw.startIndex + 1]).\(raw[raw.startIndex + 2]).\(raw[raw.startIndex + 3])"
                        let port = Int(nwPort.rawValue)
                        if let url = parseDiscoveredLanUrl(
                            serviceName: serviceName,
                            txtFp: txtFp,
                            host: hostStr,
                            port: port,
                            expectedFingerprint: expectedFingerprint
                        ) {
                            state.addMatchedUrl(url)
                            state.signalOnce(semaphore)
                        }
                    }
                }
                connection.cancel()
            case .failed, .cancelled:
                connection.cancel()
            default:
                break
            }
        }
        connection.start(queue: queue)
    }

    private final class DiscoveryState {
        private let lock = NSLock()
        private var finished = false
        private var signaled = false
        private var matchedUrls: [String] = []
        private var seenUrls = Set<String>()
        private var resolvingNames = Set<String>()
        private var activeConnections: [NWConnection] = []

        var isFinished: Bool {
            lock.lock()
            defer { lock.unlock() }
            return finished
        }

        func markResolving(_ name: String) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !finished else { return false }
            return resolvingNames.insert(name).inserted
        }

        func trackConnection(_ connection: NWConnection) -> Bool {
            lock.lock()
            defer { lock.unlock() }
            guard !finished else { return false }
            activeConnections.append(connection)
            return true
        }

        func addMatchedUrl(_ url: String) {
            lock.lock()
            if seenUrls.insert(url).inserted {
                matchedUrls.append(url)
            }
            lock.unlock()
        }

        func signalOnce(_ semaphore: DispatchSemaphore) {
            lock.lock()
            let shouldSignal = !signaled
            signaled = true
            lock.unlock()
            if shouldSignal {
                semaphore.signal()
            }
        }

        func finishAndCleanup(browser: NWBrowser, queue: DispatchQueue) {
            lock.lock()
            finished = true
            let connections = activeConnections
            activeConnections.removeAll()
            lock.unlock()

            queue.async {
                browser.cancel()
                for conn in connections {
                    conn.cancel()
                }
            }
        }

        func snapshotUrls() -> [String] {
            lock.lock()
            defer { lock.unlock() }
            return matchedUrls
        }
    }
}
