import Foundation

public enum MediaTransferStage: String {
    case request
    case ttfb
    case transfer
    case decode

    public var wire: String { rawValue }

    public var label: String {
        switch self {
        case .request: return "连接请求"
        case .ttfb: return "等待首字节"
        case .transfer: return "传输中"
        case .decode: return "解析渲染"
        }
    }
}

public enum MediaTransferKind: String {
    case pdf
    case image
    case document

    public var wire: String { rawValue }

    public var label: String {
        switch self {
        case .pdf: return "PDF"
        case .image: return "图片"
        case .document: return "文档"
        }
    }
}

public enum MediaFailureReason: String {
    case connectTimeout = "connect_timeout"
    case ttfbTimeout = "ttfb_timeout"
    case transferStall = "transfer_stall"
    case connectionReset = "connection_reset"
    case networkChanged = "network_changed"
    case dnsFailed = "dns_failed"
    case unreachable = "unreachable"
    case httpTransient = "http_transient"
    case incompleteBody = "incomplete_body"
    case ioError = "io_error"
    case pinMismatch = "pin_mismatch"
    case authExpired = "auth_expired"
    case forbidden = "forbidden"
    case notFound = "not_found"
    case httpClientError = "http_client_error"
    case tooLarge = "too_large"
    case storageFull = "storage_full"
    case invalidFormat = "invalid_format"
    case decodeFailed = "decode_failed"
    case passwordProtected = "password_protected"
    case cancelled = "cancelled"

    public var wire: String { rawValue }

    public var retryable: Bool {
        switch self {
        case .connectTimeout, .ttfbTimeout, .transferStall, .connectionReset,
             .networkChanged, .dnsFailed, .unreachable, .httpTransient,
             .incompleteBody, .ioError:
            return true
        case .pinMismatch, .authExpired, .forbidden, .notFound, .httpClientError,
             .tooLarge, .storageFull, .invalidFormat, .decodeFailed,
             .passwordProtected, .cancelled:
            return false
        }
    }
}

public struct MediaTransferProgress {
    public let transferId: String
    public let media: MediaTransferKind
    public let stage: MediaTransferStage
    public let bytesRead: Int64
    public let totalBytes: Int64?
    public let attempt: Int
    public let resumedBytes: Int64
    public let retrying: Bool
    public let retryReason: MediaFailureReason?
    public let statusText: String

    public init(
        transferId: String = "",
        media: MediaTransferKind = .pdf,
        stage: MediaTransferStage,
        bytesRead: Int64,
        totalBytes: Int64?,
        attempt: Int = 1,
        resumedBytes: Int64 = 0,
        retrying: Bool = false,
        retryReason: MediaFailureReason? = nil,
        statusText: String? = nil
    ) {
        self.transferId = transferId
        self.media = media
        self.stage = stage
        self.bytesRead = bytesRead
        self.totalBytes = totalBytes
        self.attempt = attempt
        self.resumedBytes = resumedBytes
        self.retrying = retrying
        self.retryReason = retryReason
        self.statusText = statusText ?? formatMediaTransferStatus(
            media: media,
            stage: stage,
            bytesRead: bytesRead,
            totalBytes: totalBytes,
            attempt: attempt,
            resumedBytes: resumedBytes,
            retrying: retrying,
            retryReason: retryReason
        )
    }

    public var percentInt: Int {
        guard let totalBytes, totalBytes > 0 else { return -1 }
        let clamped = min(max(0, bytesRead), totalBytes)
        return Int((clamped * 100) / totalBytes)
    }

    public func toJSObject() -> [String: Any] {
        var obj: [String: Any] = [
            "transferId": transferId,
            "stage": stage.wire,
            "bytesRead": bytesRead,
            "attempt": attempt,
            "resumedBytes": resumedBytes,
            "retrying": retrying,
            "statusText": statusText,
        ]
        if let totalBytes {
            obj["totalBytes"] = totalBytes
        }
        return obj
    }
}

public struct ComputerResource {
    public let status: Int
    public let mimeType: String
    public let data: Data

    public init(status: Int, mimeType: String = "text/plain", data: Data = Data()) {
        self.status = status
        self.mimeType = mimeType
        self.data = data
    }
}

public struct MediaTransferRecord {
    public let at: Int64
    public let media: MediaTransferKind
    public let stage: MediaTransferStage
    public let outcome: String
    public let httpStatus: Int?
    public let bytesRead: Int64
    public let totalBytes: Int64?
    public let resumedBytes: Int64
    public let attempts: Int
    public let elapsedMs: Int64
    public let ttfbMs: Int64?
    public let errorClass: String?
    public let reason: MediaFailureReason?

    public func toJSObject() -> [String: Any] {
        var obj: [String: Any] = [
            "at": at,
            "media": media.wire,
            "stage": stage.wire,
            "outcome": outcome,
            "bytesRead": max(0, bytesRead),
            "resumedBytes": max(0, resumedBytes),
            "attempts": max(1, attempts),
            "elapsedMs": max(0, elapsedMs),
        ]
        if let httpStatus { obj["httpStatus"] = httpStatus }
        if let totalBytes, totalBytes >= 0 { obj["totalBytes"] = totalBytes }
        if let ttfbMs { obj["ttfbMs"] = max(0, ttfbMs) }
        if let errorClass { obj["errorClass"] = sanitizeDiagnosticErrorClass(errorClass) }
        if let reason { obj["reason"] = reason.wire }
        return obj
    }
}

public final class MediaTransferRecorder {
    private let lock = NSLock()
    private let maxEntries: Int
    private var entries: [MediaTransferRecord] = []

    public init(maxEntries: Int = 50) {
        self.maxEntries = maxEntries
    }

    public func record(_ entry: MediaTransferRecord) {
        lock.lock()
        defer { lock.unlock() }
        if entries.count >= maxEntries {
            entries.removeFirst(entries.count - maxEntries + 1)
        }
        entries.append(entry)
    }

    public func snapshot() -> [MediaTransferRecord] {
        lock.lock()
        defer { lock.unlock() }
        return entries
    }

    public func toJSArray() -> [[String: Any]] {
        snapshot().map { $0.toJSObject() }
    }

    public func clear() {
        lock.lock()
        defer { lock.unlock() }
        entries.removeAll()
    }
}

public struct MediaTransferError: Error, LocalizedError {
    public let media: MediaTransferKind
    public let stage: MediaTransferStage
    public let reason: MediaFailureReason
    public let bytesRead: Int64
    public let totalBytes: Int64?
    public let httpStatus: Int?
    public let legacyCode: String
    public let canResume: Bool
    public let message: String

    public init(
        media: MediaTransferKind,
        stage: MediaTransferStage,
        reason: MediaFailureReason,
        bytesRead: Int64 = 0,
        totalBytes: Int64? = nil,
        httpStatus: Int? = nil,
        legacyCode: String? = nil,
        canResume: Bool? = nil,
        customMessage: String? = nil
    ) {
        self.media = media
        self.stage = stage
        self.reason = reason
        self.bytesRead = bytesRead
        self.totalBytes = totalBytes
        self.httpStatus = httpStatus
        self.legacyCode = legacyCode ?? defaultMediaErrorCode(media: media, reason: reason)
        self.canResume = canResume ?? (reason.retryable && bytesRead > 0)
        self.message = customMessage ?? formatMediaFailureMessage(
            media: media,
            stage: stage,
            reason: reason,
            bytesRead: bytesRead,
            totalBytes: totalBytes,
            httpStatus: httpStatus
        )
    }

    public var errorDescription: String? { message }
}

public struct HttpContentRange {
    public let start: Int64
    public let end: Int64
    public let total: Int64
    public var length: Int64 { end - start + 1 }
}

private let safeErrorClassPattern = "^[A-Za-z][A-Za-z0-9_.$]{0,63}$"
private let contentRangeRegex = try! NSRegularExpression(pattern: "^bytes\\s+(\\d+)-(\\d+)/(\\d+)$", options: [.caseInsensitive])
public let PDF_MAGIC_PREFIX = Data("%PDF-".utf8)
private let stalePdfTempAgeSeconds: TimeInterval = 15 * 60

public func sanitizeDiagnosticErrorClass(_ raw: String?) -> String {
    let trimmed = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return matchesFullRegex(trimmed, pattern: safeErrorClassPattern) ? trimmed : "UnknownError"
}

public func parseHttpContentRange(_ header: String?) -> HttpContentRange? {
    guard let trimmed = header?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
        return nil
    }
    let nsRange = NSRange(trimmed.startIndex..<trimmed.endIndex, in: trimmed)
    guard let match = contentRangeRegex.firstMatch(in: trimmed, options: [], range: nsRange),
          match.numberOfRanges == 4,
          let r1 = Range(match.range(at: 1), in: trimmed),
          let r2 = Range(match.range(at: 2), in: trimmed),
          let r3 = Range(match.range(at: 3), in: trimmed),
          let start = Int64(trimmed[r1]),
          let end = Int64(trimmed[r2]),
          let total = Int64(trimmed[r3]),
          start >= 0, end >= start, total > end else {
        return nil
    }
    return HttpContentRange(start: start, end: end, total: total)
}

public func isStrongEtag(_ etag: String?) -> Bool {
    guard let trimmed = etag?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
    return trimmed.count >= 2 && trimmed.hasPrefix("\"") && trimmed.hasSuffix("\"")
}

public func pdfMediaMime(_ value: String?) -> String? {
    guard let raw = value else { return nil }
    let clean = raw.split(separator: ";", maxSplits: 1, omittingEmptySubsequences: false)
        .first?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased()
    return clean == "application/pdf" ? "application/pdf" : nil
}

public func mapMediaReasonToHistoryReason(_ reason: MediaFailureReason) -> String {
    switch reason {
    case .forbidden, .pinMismatch:
        return HistoryMediaReason.forbidden.wire
    case .notFound:
        return HistoryMediaReason.notFound.wire
    case .tooLarge, .storageFull:
        return HistoryMediaReason.tooLarge.wire
    case .invalidFormat, .decodeFailed, .passwordProtected, .httpClientError:
        return HistoryMediaReason.format.wire
    default:
        return HistoryMediaReason.network.wire
    }
}

public func formatTransferBytes(_ bytes: Int64) -> String {
    let safe = max(0, bytes)
    if safe < 1024 {
        return "\(safe) B"
    }
    if safe < 1024 * 1024 {
        let kb = min(max(1, (safe + 512) / 1024), 1023)
        return "\(kb) KB"
    }
    return String(format: "%.1f MB", Double(safe) / (1024.0 * 1024.0))
}

public func formatTransferPercent(bytesRead: Int64, totalBytes: Int64) -> String {
    guard totalBytes > 0 else { return "" }
    let clamped = min(max(0, bytesRead), totalBytes)
    if clamped == 0 { return "0%" }
    if clamped >= totalBytes { return "100%" }
    let percent = (Double(clamped) * 100.0) / Double(totalBytes)
    if percent < 0.1 { return "<0.1%" }
    if percent < 10.0 { return String(format: "%.1f%%", percent) }
    return "\(Int(percent))%"
}

private func formatTransferProgressSummary(bytesRead: Int64, totalBytes: Int64?) -> String {
    let readText = formatTransferBytes(bytesRead)
    if let totalBytes, totalBytes > 0 {
        return "\(readText) / \(formatTransferBytes(totalBytes))"
    }
    return readText
}

private func shortRetryReasonLabel(_ reason: MediaFailureReason?) -> String {
    switch reason {
    case .connectTimeout: return "连接超时"
    case .ttfbTimeout: return "响应超时"
    case .transferStall: return "传输停顿"
    case .connectionReset: return "连接重置"
    case .networkChanged: return "网络切换"
    case .dnsFailed: return "域名解析异常"
    case .unreachable: return "暂未连上电脑"
    case .httpTransient: return "服务繁忙"
    case .incompleteBody: return "数据未传完"
    default: return "连接中断"
    }
}

public func formatMediaTransferStatus(
    media: MediaTransferKind,
    stage: MediaTransferStage,
    bytesRead: Int64,
    totalBytes: Int64?,
    attempt: Int,
    resumedBytes: Int64,
    retrying: Bool,
    retryReason: MediaFailureReason?
) -> String {
    if retrying {
        let why = shortRetryReasonLabel(retryReason)
        if bytesRead > 0 {
            return "\(why)，正在第 \(attempt) 次续传（已传 \(formatTransferProgressSummary(bytesRead: bytesRead, totalBytes: totalBytes))）…"
        }
        return "\(why)，正在第 \(attempt) 次重试…"
    }
    switch stage {
    case .request:
        if attempt > 1 && resumedBytes > 0 {
            return "连接请求 · 第 \(attempt) 次续传（已传 \(formatTransferProgressSummary(bytesRead: resumedBytes, totalBytes: totalBytes))）…"
        }
        return "连接请求 · 正在连接电脑…"
    case .ttfb:
        if resumedBytes > 0 {
            return "等待首字节 · 正在从 \(formatTransferBytes(resumedBytes)) 处续传…"
        }
        return "等待首字节 · 正在等待电脑响应…"
    case .transfer:
        if let totalBytes, totalBytes > 0 {
            return "传输中 · \(formatTransferBytes(bytesRead)) / \(formatTransferBytes(totalBytes)) · \(formatTransferPercent(bytesRead: bytesRead, totalBytes: totalBytes))"
        }
        return "传输中 · 已接收 \(formatTransferBytes(bytesRead))"
    case .decode:
        if bytesRead > 0 {
            return "解析渲染 · 正在打开 \(media.label)（\(formatTransferBytes(bytesRead))）…"
        }
        return "解析渲染 · 正在解析 \(media.label)…"
    }
}

public func defaultMediaErrorCode(media: MediaTransferKind, reason: MediaFailureReason) -> String {
    switch reason {
    case .cancelled: return "CANCELLED"
    case .authExpired: return "SESSION_EXPIRED"
    case .pinMismatch: return "LAN_PIN_MISMATCH"
    case .forbidden: return "FORBIDDEN"
    case .notFound: return "NOT_FOUND"
    case .tooLarge:
        switch media {
        case .image: return "IMAGE_TOO_LARGE"
        case .document: return "DOCUMENT_TOO_LARGE"
        case .pdf: return "PDF_TOO_LARGE"
        }
    case .storageFull: return "STORAGE_FULL"
    case .invalidFormat, .decodeFailed, .passwordProtected:
        switch media {
        case .image: return "IMAGE_FORMAT"
        case .document: return "DOCUMENT_FORMAT"
        case .pdf: return "PDF_DECODE_FAILED"
        }
    case .transferStall, .ttfbTimeout, .connectTimeout: return "TRANSFER_TIMEOUT"
    case .connectionReset, .networkChanged, .incompleteBody: return "TRANSFER_INTERRUPTED"
    default:
        return media == .pdf ? "PDF_UNAVAILABLE" : "OFFLINE"
    }
}

public func formatMediaFailureMessage(
    media: MediaTransferKind,
    stage: MediaTransferStage,
    reason: MediaFailureReason,
    bytesRead: Int64,
    totalBytes: Int64?,
    httpStatus: Int? = nil
) -> String {
    let bytesNote: String
    if bytesRead > 0 {
        bytesNote = "（已传 \(formatTransferProgressSummary(bytesRead: bytesRead, totalBytes: totalBytes))）"
    } else if let totalBytes, totalBytes > 0, (stage == .transfer || stage == .decode) {
        bytesNote = "（已传 0 B / \(formatTransferBytes(totalBytes))）"
    } else {
        bytesNote = ""
    }
    switch reason {
    case .connectTimeout:
        return "\(stage.label)阶段超时：连接电脑超时，请检查网络或 VPN 后重试。"
    case .ttfbTimeout:
        return "\(stage.label)阶段超时\(bytesNote)：请求已发出但电脑长时间未响应，请稍后重试。"
    case .transferStall:
        return "\(stage.label)阶段停顿超时\(bytesNote)：连接长时间未收到新数据，可重试继续。"
    case .connectionReset:
        return "\(stage.label)阶段连接被重置\(bytesNote)：网络波动导致中断，可重试继续。"
    case .networkChanged:
        return "\(stage.label)阶段因网络切换中断\(bytesNote)：网络恢复后可重试继续。"
    case .dnsFailed:
        return "\(stage.label)阶段域名解析失败：暂时无法解析电脑地址，请检查网络或 VPN。"
    case .unreachable:
        return "\(stage.label)阶段无法连接电脑：请确认电脑 AgentRelay 在线且网络互通。"
    case .httpTransient:
        return "\(stage.label)阶段电脑服务暂不可用（HTTP \(httpStatus ?? 503)）\(bytesNote)，请稍后重试。"
    case .incompleteBody:
        return "\(stage.label)阶段未传输完整\(bytesNote)：连接提前结束，可重试继续。"
    case .pinMismatch:
        return "安全校验失败：电脑证书指纹与配对信息不符，请核对后重新配对。"
    case .authExpired:
        return "手机配对已失效（HTTP 401），请重新连接电脑。"
    case .forbidden:
        return "电脑拒绝预览该\(media.label)（HTTP 403）：文件不在允许预览的范围内。"
    case .notFound:
        return "电脑上未找到该\(media.label)（HTTP 404）：文件可能已移动或删除。"
    case .httpClientError:
        return "电脑无法提供该\(media.label)（HTTP \(httpStatus ?? 400)），请在电脑查看原文件。"
    case .tooLarge:
        return "\(media.label)体积超出手机预览上限\(bytesNote)，请在电脑查看原文件。"
    case .storageFull:
        return "\(stage.label)阶段失败\(bytesNote)：手机存储空间不足，清理后重试。"
    case .invalidFormat:
        return "\(stage.label)阶段格式无效\(bytesNote)：返回内容不是有效的 \(media.label)，请确认电脑文件已生成完整。"
    case .decodeFailed:
        return "\(stage.label)阶段解析失败\(bytesNote)：\(media.label)内容损坏或无法解码，请在电脑检查原文件。"
    case .passwordProtected:
        return "\(stage.label)阶段失败：PDF 受密码保护，请在电脑上打开。"
    case .cancelled:
        return "已关闭预览。"
    case .ioError:
        return "\(stage.label)阶段传输异常\(bytesNote)：请检查网络连接后重试。"
    }
}

public func sweepStalePdfTemps(in directory: URL = FileManager.default.temporaryDirectory, now: Date = Date()) {
    let fm = FileManager.default
    guard let urls = try? fm.contentsOfDirectory(
        at: directory,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
    ) else { return }
    for url in urls {
        let name = url.lastPathComponent
        guard name.hasPrefix("pdf-") && name.hasSuffix(".tmp") else { continue }
        let mod = (try? url.resourceValues(forKeys: [.contentModificationDateKey]).contentModificationDate) ?? .distantPast
        if now.timeIntervalSince(mod) >= stalePdfTempAgeSeconds {
            try? fm.removeItem(at: url)
        }
    }
}

public func availableVolumeBytes(at directory: URL = FileManager.default.temporaryDirectory) -> Int64 {
    if let values = try? directory.resourceValues(forKeys: [.volumeAvailableCapacityForImportantUsageKey]),
       let cap = values.volumeAvailableCapacityForImportantUsage {
        return cap
    }
    if let values = try? directory.resourceValues(forKeys: [.volumeAvailableCapacityKey]),
       let cap = values.volumeAvailableCapacity {
        return Int64(cap)
    }
    return 1024 * 1024 * 1024
}

// MARK: - Sinks & Resume Cursor

internal protocol ResumableMediaSink: AnyObject {
    var bytesWritten: Int64 { get }
    var maxCapacity: Int64 { get }
    func write(_ chunk: Data) throws
    func reset() throws
    func readPrefix(length: Int) throws -> Data
    func close()
    func discard()
}

internal enum MediaSinkError: Error {
    case storageLimit
    case payloadLimit
    case io(Error)
}

internal final class MemoryMediaSink: ResumableMediaSink {
    let maxCapacity: Int64
    private var buffer = Data()
    var bytesWritten: Int64 { Int64(buffer.count) }

    init(maxCapacity: Int64) {
        self.maxCapacity = maxCapacity
    }

    func write(_ chunk: Data) throws {
        guard !chunk.isEmpty else { return }
        if bytesWritten + Int64(chunk.count) > maxCapacity {
            throw MediaSinkError.payloadLimit
        }
        buffer.append(chunk)
    }

    func reset() {
        buffer.removeAll(keepingCapacity: true)
    }

    func readPrefix(length: Int) -> Data {
        let count = min(length, buffer.count)
        return count > 0 ? buffer.prefix(count) : Data()
    }

    func snapshotData() -> Data { buffer }
    func close() {}
    func discard() { buffer.removeAll(keepingCapacity: false) }
}

internal final class TempFileMediaSink: ResumableMediaSink {
    let fileURL: URL
    let maxCapacity: Int64
    private var handle: FileHandle?
    private(set) var bytesWritten: Int64 = 0

    init(fileURL: URL, maxCapacity: Int64) throws {
        self.fileURL = fileURL
        self.maxCapacity = maxCapacity
        let fm = FileManager.default
        if !fm.fileExists(atPath: fileURL.path) {
            fm.createFile(atPath: fileURL.path, contents: nil)
        }
        let fh = try FileHandle(forUpdating: fileURL)
        let size = try fh.seekToEnd()
        self.handle = fh
        self.bytesWritten = Int64(size)
    }

    func write(_ chunk: Data) throws {
        guard !chunk.isEmpty else { return }
        if bytesWritten + Int64(chunk.count) > maxCapacity {
            throw MediaSinkError.storageLimit
        }
        guard let fh = handle else {
            throw MediaSinkError.io(NSError(domain: "TempFileMediaSink", code: -1))
        }
        do {
            try fh.write(contentsOf: chunk)
            bytesWritten += Int64(chunk.count)
        } catch {
            throw MediaSinkError.io(error)
        }
    }

    func reset() throws {
        if handle == nil {
            handle = try FileHandle(forUpdating: fileURL)
        }
        guard let fh = handle else { return }
        try fh.truncate(atOffset: 0)
        try fh.seek(toOffset: 0)
        bytesWritten = 0
    }

    func readPrefix(length: Int) throws -> Data {
        let count = min(length, Int(min(bytesWritten, Int64(Int.max))))
        guard count > 0, let fh = handle else { return Data() }
        let saved = try fh.offset()
        defer { try? fh.seek(toOffset: saved) }
        try fh.seek(toOffset: 0)
        return (try fh.read(upToCount: count)) ?? Data()
    }

    func close() {
        let fh = handle
        handle = nil
        try? fh?.close()
    }

    func discard() {
        close()
        try? FileManager.default.removeItem(at: fileURL)
    }
}

internal final class MediaResumeCursor {
    var expectedTotalBytes: Int64?
    var validatorEtag: String?
    var validatorLastModified: String?
    var acceptsRanges: Bool = true
    var validatedMime: String?

    func clear() {
        expectedTotalBytes = nil
        validatorEtag = nil
        validatorLastModified = nil
        acceptsRanges = true
        validatedMime = nil
    }
}

public struct MediaTransferPolicy {
    public let ttfbTimeoutSeconds: TimeInterval
    public let stallTimeoutSeconds: TimeInterval
    public let maxRetries: Int
    public let maxVersionResetRetries: Int
    public let retryDelaysSeconds: [TimeInterval]
    public let progressMinIntervalSeconds: TimeInterval
    public let progressMinBytesDelta: Int64

    public init(
        ttfbTimeoutSeconds: TimeInterval = 15.0,
        stallTimeoutSeconds: TimeInterval = 12.0,
        maxRetries: Int = 3,
        maxVersionResetRetries: Int = 1,
        retryDelaysSeconds: [TimeInterval] = [0.25, 0.70, 1.50],
        progressMinIntervalSeconds: TimeInterval = 0.10,
        progressMinBytesDelta: Int64 = 64 * 1024
    ) {
        self.ttfbTimeoutSeconds = ttfbTimeoutSeconds
        self.stallTimeoutSeconds = stallTimeoutSeconds
        self.maxRetries = maxRetries
        self.maxVersionResetRetries = maxVersionResetRetries
        self.retryDelaysSeconds = retryDelaysSeconds
        self.progressMinIntervalSeconds = progressMinIntervalSeconds
        self.progressMinBytesDelta = progressMinBytesDelta
    }
}

// MARK: - Resumable Streaming Transfer Runner

internal enum MediaAttemptOutcome {
    case completed(mime: String, httpStatus: Int)
    case rangeVersionMismatch
    case retryable(reason: MediaFailureReason, stage: MediaTransferStage, httpStatus: Int?, errorClass: String)
    case terminal(MediaTransferError)
}

internal final class ResumableMediaTransfer {
    private let transferId: String
    private let media: MediaTransferKind
    private let sink: ResumableMediaSink
    private let cursor = MediaResumeCursor()
    private let policy: MediaTransferPolicy
    private let recorder: MediaTransferRecorder?
    private let validateMime: (String?) -> String?
    private let requiredPrefix: Data?
    private let onProgress: (MediaTransferProgress) -> Void
    private let prepareRequest: (_ route: GatewaySession, _ offset: Int64, _ ifRangeEtag: String?) throws -> (PhoneNetworkClient.PreparedRoute, URLRequest)
    private let onUnauthorized: (GatewaySession) -> Void
    private let recoverRoute: ((_ current: GatewaySession, _ reason: MediaFailureReason, _ done: @escaping (GatewaySession?) -> Void) -> Void)?

    private let queue = DispatchQueue(label: "local.deskduo.app.mediatransfer")
    private var currentRoute: GatewaySession
    private var startedAt = Date()
    private var attempts = 0
    private var transientRetries = 0
    private var versionResetRetries = 0
    private var resumedBytes: Int64 = 0
    private var firstTtfbMs: Int64?
    private var lastHttpStatus: Int?
    private var cancelled = false
    private var activeTask: URLSessionDataTask?
    private var activeDelegate: StreamingAttemptDelegate?
    private var activePrepared: PhoneNetworkClient.PreparedRoute?
    private var initialTask: URLSessionDataTask?
    private var finished = false
    private var onComplete: ((Result<(ResumableMediaSink, String), MediaTransferError>) -> Void)?

    init(
        transferId: String,
        media: MediaTransferKind,
        initialRoute: GatewaySession,
        sink: ResumableMediaSink,
        policy: MediaTransferPolicy = MediaTransferPolicy(),
        recorder: MediaTransferRecorder? = nil,
        validateMime: @escaping (String?) -> String?,
        requiredPrefix: Data? = nil,
        prepareRequest: @escaping (_ route: GatewaySession, _ offset: Int64, _ ifRangeEtag: String?) throws -> (PhoneNetworkClient.PreparedRoute, URLRequest),
        onUnauthorized: @escaping (GatewaySession) -> Void = { _ in },
        recoverRoute: ((_ current: GatewaySession, _ reason: MediaFailureReason, _ done: @escaping (GatewaySession?) -> Void) -> Void)? = nil,
        onProgress: @escaping (MediaTransferProgress) -> Void = { _ in }
    ) {
        self.transferId = transferId
        self.media = media
        self.currentRoute = initialRoute
        self.sink = sink
        self.policy = policy
        self.recorder = recorder
        self.validateMime = validateMime
        self.requiredPrefix = requiredPrefix
        self.prepareRequest = prepareRequest
        self.onUnauthorized = onUnauthorized
        self.recoverRoute = recoverRoute
        self.onProgress = onProgress
    }

    /// Starts the resumable transfer and returns the first `URLSessionTask` handle.
    @discardableResult
    func start(completion: @escaping (Result<(ResumableMediaSink, String), MediaTransferError>) -> Void) -> URLSessionTask? {
        var returnedTask: URLSessionTask?
        queue.sync {
            self.onComplete = completion
            self.startedAt = Date()
            returnedTask = self.launchAttemptLocked()
            self.initialTask = returnedTask as? URLSessionDataTask
        }
        return returnedTask
    }

    func cancel() {
        queue.async {
            guard !self.cancelled else { return }
            self.cancelled = true
            self.activeDelegate?.markUserCancelled()
            self.activeTask?.cancel()
            self.activePrepared?.session.invalidateAndCancel()
        }
    }

    private func checkExternalCancelLocked() -> Bool {
        if cancelled { return true }
        if let first = initialTask, first.state == .canceling {
            cancelled = true
            return true
        }
        return false
    }

    private func finishLocked(_ result: Result<(ResumableMediaSink, String), MediaTransferError>) {
        guard !finished else { return }
        finished = true
        let callback = onComplete
        onComplete = nil
        activeDelegate?.invalidate()
        activeDelegate = nil
        activeTask = nil
        activePrepared?.session.finishTasksAndInvalidate()
        activePrepared = nil
        switch result {
        case .success(let pair):
            recordTerminalLocked(stage: .decode, outcome: "ok", httpStatus: lastHttpStatus, errorClass: nil, reason: nil)
            callback?(.success(pair))
        case .failure(let error):
            let outcome = error.reason == .cancelled ? "cancelled" : "failed"
            recordTerminalLocked(
                stage: error.stage,
                outcome: outcome,
                httpStatus: error.httpStatus ?? lastHttpStatus,
                errorClass: error.legacyCode,
                reason: error.reason
            )
            sink.discard()
            callback?(.failure(error))
        }
    }

    private func recordTerminalLocked(
        stage: MediaTransferStage,
        outcome: String,
        httpStatus: Int?,
        errorClass: String?,
        reason: MediaFailureReason?
    ) {
        let elapsedMs = max(0, Int64(Date().timeIntervalSince(startedAt) * 1000))
        let entry = MediaTransferRecord(
            at: Int64(Date().timeIntervalSince1970 * 1000),
            media: media,
            stage: stage,
            outcome: outcome,
            httpStatus: httpStatus,
            bytesRead: sink.bytesWritten,
            totalBytes: cursor.expectedTotalBytes,
            resumedBytes: resumedBytes,
            attempts: max(1, attempts),
            elapsedMs: elapsedMs,
            ttfbMs: firstTtfbMs,
            errorClass: errorClass,
            reason: reason
        )
        recorder?.record(entry)
    }

    private func emitProgress(_ progress: MediaTransferProgress) {
        onProgress(progress)
    }

    private func launchAttemptLocked() -> URLSessionDataTask? {
        if checkExternalCancelLocked() {
            finishLocked(.failure(MediaTransferError(
                media: media,
                stage: .request,
                reason: .cancelled,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes
            )))
            return nil
        }

        attempts += 1
        if sink.bytesWritten > 0 && !cursor.acceptsRanges {
            try? sink.reset()
            cursor.clear()
        }
        let requestedOffset: Int64 = (sink.bytesWritten > 0 && cursor.acceptsRanges) ? sink.bytesWritten : 0
        let ifRangeEtag = requestedOffset > 0 ? (isStrongEtag(cursor.validatorEtag) ? cursor.validatorEtag : nil) : nil

        let prepared: PhoneNetworkClient.PreparedRoute
        var request: URLRequest
        do {
            (prepared, request) = try prepareRequest(currentRoute, requestedOffset, ifRangeEtag)
        } catch let failure as HistoryMediaFailure {
            let reason: MediaFailureReason = failure.code == "CANCELLED" ? .cancelled
                : (failure.code == "GATEWAY_CHANGED" ? .authExpired : .invalidFormat)
            finishLocked(.failure(MediaTransferError(
                media: media,
                stage: .request,
                reason: reason,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes,
                customMessage: failure.message
            )))
            return nil
        } catch {
            let reason: MediaFailureReason = isPinMismatchError(error) ? .pinMismatch : .ioError
            finishLocked(.failure(MediaTransferError(
                media: media,
                stage: .request,
                reason: reason,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes
            )))
            return nil
        }

        // Strict idempotency guard: never Range-resume non-GET requests.
        if (request.httpMethod ?? "GET").uppercased() != "GET" {
            finishLocked(.failure(MediaTransferError(
                media: media,
                stage: .request,
                reason: .invalidFormat,
                customMessage: "仅支持幂等 GET 媒体续传。"
            )))
            return nil
        }

        if requestedOffset > 0 {
            request.setValue("bytes=\(requestedOffset)-", forHTTPHeaderField: "Range")
            if let ifRangeEtag {
                request.setValue(ifRangeEtag, forHTTPHeaderField: "If-Range")
            }
        }

        emitProgress(MediaTransferProgress(
            transferId: transferId,
            media: media,
            stage: .request,
            bytesRead: sink.bytesWritten,
            totalBytes: cursor.expectedTotalBytes,
            attempt: attempts,
            resumedBytes: requestedOffset
        ))

        let attemptNumber = attempts
        let routeSnapshot = currentRoute
        let delegate = StreamingAttemptDelegate(
            transferId: transferId,
            media: media,
            sink: sink,
            cursor: cursor,
            policy: policy,
            attempt: attemptNumber,
            requestedOffset: requestedOffset,
            resumedBytes: resumedBytes,
            startedAt: startedAt,
            validateMime: validateMime,
            requiredPrefix: requiredPrefix,
            tlsDelegate: prepared.delegate,
            checkPinError: { prepared.checkError($0) },
            onUnauthorized: { [weak self] in self?.onUnauthorized(routeSnapshot) },
            onProgress: { [weak self] progress in self?.emitProgress(progress) },
            onTtfb: { [weak self] ms in
                self?.queue.async {
                    if self?.firstTtfbMs == nil { self?.firstTtfbMs = ms }
                }
            },
            onResumedBytes: { [weak self] value in
                self?.queue.async {
                    if let self { self.resumedBytes = max(self.resumedBytes, value) }
                }
            },
            onFinished: { [weak self] outcome in
                self?.queue.async {
                    self?.handleAttemptOutcomeLocked(outcome)
                }
            }
        )

        let config = prepared.session.configuration
        config.timeoutIntervalForRequest = max(policy.ttfbTimeoutSeconds, policy.stallTimeoutSeconds) + 5
        config.timeoutIntervalForResource = 300
        let opQueue = OperationQueue()
        opQueue.maxConcurrentOperationCount = 1
        let streamSession = URLSession(configuration: config, delegate: delegate, delegateQueue: opQueue)

        let task = streamSession.dataTask(with: request)
        delegate.bind(task: task, session: streamSession)
        self.activeDelegate = delegate
        self.activeTask = task
        self.activePrepared = prepared

        emitProgress(MediaTransferProgress(
            transferId: transferId,
            media: media,
            stage: .ttfb,
            bytesRead: sink.bytesWritten,
            totalBytes: cursor.expectedTotalBytes,
            attempt: attemptNumber,
            resumedBytes: requestedOffset
        ))
        task.resume()
        return task
    }

    private func handleAttemptOutcomeLocked(_ outcome: MediaAttemptOutcome) {
        guard !finished else { return }
        activeDelegate = nil
        activeTask = nil
        activePrepared?.session.finishTasksAndInvalidate()
        activePrepared = nil

        switch outcome {
        case .completed(let mime, let status):
            lastHttpStatus = status
            let totalForDecode = cursor.expectedTotalBytes ?? sink.bytesWritten
            emitProgress(MediaTransferProgress(
                transferId: transferId,
                media: media,
                stage: .decode,
                bytesRead: sink.bytesWritten,
                totalBytes: totalForDecode,
                attempt: attempts,
                resumedBytes: resumedBytes
            ))
            finishLocked(.success((sink, mime)))

        case .rangeVersionMismatch:
            if versionResetRetries < policy.maxVersionResetRetries {
                versionResetRetries += 1
                try? sink.reset()
                cursor.clear()
                resumedBytes = 0
                _ = launchAttemptLocked()
            } else {
                finishLocked(.failure(MediaTransferError(
                    media: media,
                    stage: .transfer,
                    reason: .invalidFormat,
                    bytesRead: sink.bytesWritten,
                    totalBytes: cursor.expectedTotalBytes,
                    httpStatus: 206
                )))
            }

        case .terminal(let error):
            if let status = error.httpStatus { lastHttpStatus = status }
            finishLocked(.failure(error))

        case .retryable(let reason, let stage, let httpStatus, _):
            if let httpStatus { lastHttpStatus = httpStatus }
            if checkExternalCancelLocked() {
                finishLocked(.failure(MediaTransferError(
                    media: media,
                    stage: stage,
                    reason: .cancelled,
                    bytesRead: sink.bytesWritten,
                    totalBytes: cursor.expectedTotalBytes
                )))
                return
            }
            if !reason.retryable || transientRetries >= policy.maxRetries {
                finishLocked(.failure(MediaTransferError(
                    media: media,
                    stage: stage,
                    reason: reason,
                    bytesRead: sink.bytesWritten,
                    totalBytes: cursor.expectedTotalBytes,
                    httpStatus: httpStatus
                )))
                return
            }
            transientRetries += 1
            emitProgress(MediaTransferProgress(
                transferId: transferId,
                media: media,
                stage: stage,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes,
                attempt: attempts + 1,
                resumedBytes: sink.bytesWritten,
                retrying: true,
                retryReason: reason
            ))
            let delayIdx = min(transientRetries - 1, max(0, policy.retryDelaysSeconds.count - 1))
            let delay = policy.retryDelaysSeconds.isEmpty ? 0.25 : policy.retryDelaysSeconds[delayIdx]
            queue.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self, !self.finished else { return }
                if self.checkExternalCancelLocked() {
                    self.finishLocked(.failure(MediaTransferError(
                        media: self.media,
                        stage: stage,
                        reason: .cancelled,
                        bytesRead: self.sink.bytesWritten,
                        totalBytes: self.cursor.expectedTotalBytes
                    )))
                    return
                }
                if let recover = self.recoverRoute {
                    let routeBefore = self.currentRoute
                    recover(routeBefore, reason) { [weak self] nextRoute in
                        guard let self else { return }
                        self.queue.async {
                            guard !self.finished else { return }
                            if let nextRoute { self.currentRoute = nextRoute }
                            _ = self.launchAttemptLocked()
                        }
                    }
                } else {
                    _ = self.launchAttemptLocked()
                }
            }
        }
    }
}

private final class StreamingAttemptDelegate: NSObject, URLSessionDataDelegate {
    private let transferId: String
    private let media: MediaTransferKind
    private let sink: ResumableMediaSink
    private let cursor: MediaResumeCursor
    private let policy: MediaTransferPolicy
    private let attempt: Int
    private let requestedOffset: Int64
    private var resumedBytes: Int64
    private let startedAt: Date
    private let validateMime: (String?) -> String?
    private let requiredPrefix: Data?
    private let tlsDelegate: PinnedURLSessionDelegate
    private let checkPinError: (Error) -> Error
    private let onUnauthorized: () -> Void
    private let onProgress: (MediaTransferProgress) -> Void
    private let onTtfb: (Int64) -> Void
    private let onResumedBytes: (Int64) -> Void
    private let onFinished: (MediaAttemptOutcome) -> Void

    private weak var task: URLSessionDataTask?
    private var session: URLSession?
    private var watchdog: DispatchSourceTimer?
    private let watchdogQueue = DispatchQueue(label: "local.deskduo.app.mediawatchdog")

    private var stage: MediaTransferStage = .ttfb
    private var lastActivity = Date()
    private var stalledStage: MediaTransferStage?
    private var userCancelled = false
    private var completed = false

    private var httpStatus: Int = 0
    private var finalMime: String = ""
    private var expectedAttemptEnd: Int64?
    private var verifiedPrefix = false
    private var emittedChunk = false
    private var lastEmitBytes: Int64 = 0
    private var lastEmitAt = Date()

    init(
        transferId: String,
        media: MediaTransferKind,
        sink: ResumableMediaSink,
        cursor: MediaResumeCursor,
        policy: MediaTransferPolicy,
        attempt: Int,
        requestedOffset: Int64,
        resumedBytes: Int64,
        startedAt: Date,
        validateMime: @escaping (String?) -> String?,
        requiredPrefix: Data?,
        tlsDelegate: PinnedURLSessionDelegate,
        checkPinError: @escaping (Error) -> Error,
        onUnauthorized: @escaping () -> Void,
        onProgress: @escaping (MediaTransferProgress) -> Void,
        onTtfb: @escaping (Int64) -> Void,
        onResumedBytes: @escaping (Int64) -> Void,
        onFinished: @escaping (MediaAttemptOutcome) -> Void
    ) {
        self.transferId = transferId
        self.media = media
        self.sink = sink
        self.cursor = cursor
        self.policy = policy
        self.attempt = attempt
        self.requestedOffset = requestedOffset
        self.resumedBytes = resumedBytes
        self.startedAt = startedAt
        self.validateMime = validateMime
        self.requiredPrefix = requiredPrefix
        self.tlsDelegate = tlsDelegate
        self.checkPinError = checkPinError
        self.onUnauthorized = onUnauthorized
        self.onProgress = onProgress
        self.onTtfb = onTtfb
        self.onResumedBytes = onResumedBytes
        self.onFinished = onFinished
        super.init()
        self.lastEmitBytes = sink.bytesWritten
    }

    func bind(task: URLSessionDataTask, session: URLSession) {
        self.task = task
        self.session = session
        startWatchdog()
    }

    func markUserCancelled() {
        userCancelled = true
    }

    func invalidate() {
        stopWatchdog()
        session?.invalidateAndCancel()
        session = nil
    }

    private func startWatchdog() {
        let timer = DispatchSource.makeTimerSource(queue: watchdogQueue)
        timer.schedule(deadline: .now() + 0.5, repeating: 0.5)
        timer.setEventHandler { [weak self] in
            guard let self, !self.completed else { return }
            let budget = self.stage == .transfer ? self.policy.stallTimeoutSeconds : self.policy.ttfbTimeoutSeconds
            if budget > 0 && Date().timeIntervalSince(self.lastActivity) >= budget {
                self.stalledStage = self.stage
                self.task?.cancel()
            }
        }
        watchdog = timer
        timer.resume()
    }

    private func stopWatchdog() {
        watchdog?.cancel()
        watchdog = nil
    }

    private func finish(_ outcome: MediaAttemptOutcome) {
        guard !completed else { return }
        completed = true
        stopWatchdog()
        session?.finishTasksAndInvalidate()
        session = nil
        onFinished(outcome)
    }

    func urlSession(
        _ session: URLSession,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        tlsDelegate.urlSession(session, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didReceive challenge: URLAuthenticationChallenge,
        completionHandler: @escaping (URLSession.AuthChallengeDisposition, URLCredential?) -> Void
    ) {
        tlsDelegate.urlSession(session, task: task, didReceive: challenge, completionHandler: completionHandler)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        willPerformHTTPRedirection response: HTTPURLResponse,
        newRequest request: URLRequest,
        completionHandler: @escaping (URLRequest?) -> Void
    ) {
        // Never follow redirects on authenticated media endpoints.
        completionHandler(nil)
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
    ) {
        let now = Date()
        lastActivity = now
        onTtfb(max(0, Int64(now.timeIntervalSince(startedAt) * 1000)))

        guard let http = response as? HTTPURLResponse else {
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .invalidFormat)))
            return
        }
        httpStatus = http.statusCode

        if http.value(forHTTPHeaderField: "Accept-Ranges")?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "none" {
            cursor.acceptsRanges = false
        }

        switch http.statusCode {
        case 401:
            onUnauthorized()
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .authExpired, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 401)))
            return
        case 403:
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .forbidden, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 403)))
            return
        case 404:
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .notFound, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 404)))
            return
        case 413:
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .tooLarge, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 413)))
            return
        case 415, 422:
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: http.statusCode)))
            return
        case 416:
            completionHandler(.cancel)
            if requestedOffset > 0 {
                finish(.rangeVersionMismatch)
            } else {
                finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .httpClientError, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 416)))
            }
            return
        case 408, 429, 500, 502, 503, 504:
            completionHandler(.cancel)
            finish(.retryable(reason: .httpTransient, stage: stage, httpStatus: http.statusCode, errorClass: "HttpTransient"))
            return
        case 200, 206:
            break
        default:
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .httpClientError, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: http.statusCode)))
            return
        }

        let contentType = http.value(forHTTPHeaderField: "Content-Type") ?? http.mimeType
        guard let mime = validateMime(contentType) else {
            completionHandler(.cancel)
            finish(.terminal(MediaTransferError(media: media, stage: .decode, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: http.statusCode)))
            return
        }
        finalMime = mime
        cursor.validatedMime = mime

        let contentLengthHeader = http.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init)
        let contentLength = contentLengthHeader ?? (http.expectedContentLength >= 0 ? http.expectedContentLength : -1)

        if http.statusCode == 206 {
            guard requestedOffset > 0 else {
                completionHandler(.cancel)
                finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 206)))
                return
            }
            let range = parseHttpContentRange(http.value(forHTTPHeaderField: "Content-Range"))
            let respEtag = http.value(forHTTPHeaderField: "ETag")
            let respLastMod = http.value(forHTTPHeaderField: "Last-Modified")
            let etagChanged = cursor.validatorEtag != nil && respEtag != nil && cursor.validatorEtag != respEtag
            let lastModChanged = cursor.validatorLastModified != nil && respLastMod != nil && cursor.validatorLastModified != respLastMod
            let totalChanged = cursor.expectedTotalBytes != nil && range != nil && range!.total != cursor.expectedTotalBytes!
            if range == nil || range!.start != requestedOffset || etagChanged || lastModChanged || totalChanged {
                completionHandler(.cancel)
                finish(.rangeVersionMismatch)
                return
            }
            let validRange = range!
            if contentLength >= 0 && contentLength != validRange.length {
                completionHandler(.cancel)
                finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: 206)))
                return
            }
            if validRange.total > sink.maxCapacity {
                let limitReason: MediaFailureReason = media == .pdf ? .storageFull : .tooLarge
                completionHandler(.cancel)
                finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: limitReason, bytesRead: sink.bytesWritten, totalBytes: validRange.total, httpStatus: 206)))
                return
            }
            cursor.expectedTotalBytes = validRange.total
            cursor.validatorEtag = cursor.validatorEtag ?? respEtag
            cursor.validatorLastModified = cursor.validatorLastModified ?? respLastMod
            resumedBytes = max(resumedBytes, requestedOffset)
            onResumedBytes(resumedBytes)
            expectedAttemptEnd = validRange.end + 1
        } else {
            if requestedOffset > 0 {
                do { try sink.reset() } catch {
                    completionHandler(.cancel)
                    finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .storageFull, httpStatus: 200)))
                    return
                }
            }
            if contentLength == 0 {
                completionHandler(.cancel)
                finish(.terminal(MediaTransferError(media: media, stage: .decode, reason: .invalidFormat, httpStatus: 200)))
                return
            }
            if contentLength > sink.maxCapacity {
                let limitReason: MediaFailureReason = media == .pdf ? .storageFull : .tooLarge
                completionHandler(.cancel)
                finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: limitReason, totalBytes: contentLength, httpStatus: 200)))
                return
            }
            cursor.expectedTotalBytes = contentLength >= 0 ? contentLength : nil
            cursor.validatorEtag = http.value(forHTTPHeaderField: "ETag")
            cursor.validatorLastModified = http.value(forHTTPHeaderField: "Last-Modified")
            expectedAttemptEnd = contentLength >= 0 ? contentLength : nil
        }

        stage = .transfer
        lastActivity = Date()
        lastEmitBytes = sink.bytesWritten
        lastEmitAt = lastActivity
        onProgress(MediaTransferProgress(
            transferId: transferId,
            media: media,
            stage: .transfer,
            bytesRead: sink.bytesWritten,
            totalBytes: cursor.expectedTotalBytes,
            attempt: attempt,
            resumedBytes: resumedBytes
        ))
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !completed, !data.isEmpty else { return }
        let now = Date()
        lastActivity = now

        if let total = cursor.expectedTotalBytes, sink.bytesWritten + Int64(data.count) > total {
            dataTask.cancel()
            finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: total, httpStatus: httpStatus)))
            return
        }

        do {
            try sink.write(data)
        } catch MediaSinkError.storageLimit {
            dataTask.cancel()
            finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .storageFull, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
            return
        } catch MediaSinkError.payloadLimit {
            dataTask.cancel()
            finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .tooLarge, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
            return
        } catch {
            dataTask.cancel()
            finish(.terminal(MediaTransferError(media: media, stage: .transfer, reason: .storageFull, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
            return
        }

        if !verifiedPrefix, let requiredPrefix, !requiredPrefix.isEmpty, sink.bytesWritten >= Int64(requiredPrefix.count) {
            let actual = (try? sink.readPrefix(length: requiredPrefix.count)) ?? Data()
            if actual != requiredPrefix {
                dataTask.cancel()
                finish(.terminal(MediaTransferError(media: media, stage: .decode, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
                return
            }
            verifiedPrefix = true
        }

        let bytesDelta = sink.bytesWritten - lastEmitBytes
        let timeDelta = now.timeIntervalSince(lastEmitAt)
        let doneNow = cursor.expectedTotalBytes.map { sink.bytesWritten >= $0 } ?? false
        if !emittedChunk || doneNow || bytesDelta >= policy.progressMinBytesDelta || timeDelta >= policy.progressMinIntervalSeconds {
            emittedChunk = true
            lastEmitBytes = sink.bytesWritten
            lastEmitAt = now
            onProgress(MediaTransferProgress(
                transferId: transferId,
                media: media,
                stage: .transfer,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes,
                attempt: attempt,
                resumedBytes: resumedBytes
            ))
        }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard !completed else { return }
        if let rawError = error {
            let checked = checkPinError(rawError)
            if isPinMismatchError(checked) {
                finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .pinMismatch, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
                return
            }
            if userCancelled {
                finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .cancelled, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes)))
                return
            }
            if let stalledStage {
                let reason: MediaFailureReason = stalledStage == .request ? .connectTimeout
                    : (stalledStage == .ttfb ? .ttfbTimeout : .transferStall)
                finish(.retryable(reason: reason, stage: stalledStage, httpStatus: httpStatus > 0 ? httpStatus : nil, errorClass: "MediaStall"))
                return
            }
            let nsErr = checked as NSError
            if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
                finish(.terminal(MediaTransferError(media: media, stage: stage, reason: .cancelled, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes)))
                return
            }
            let reason = classifyURLSessionError(checked, stage: stage)
            finish(.retryable(reason: reason, stage: stage, httpStatus: httpStatus > 0 ? httpStatus : nil, errorClass: String(describing: type(of: checked))))
            return
        }

        if sink.bytesWritten == 0 {
            if let expectedAttemptEnd, expectedAttemptEnd > 0 {
                finish(.retryable(reason: .incompleteBody, stage: .transfer, httpStatus: httpStatus, errorClass: "IncompleteBody"))
            } else {
                finish(.terminal(MediaTransferError(media: media, stage: .decode, reason: .invalidFormat, httpStatus: httpStatus)))
            }
            return
        }
        if let expectedAttemptEnd, sink.bytesWritten != expectedAttemptEnd {
            finish(.retryable(reason: .incompleteBody, stage: .transfer, httpStatus: httpStatus, errorClass: "IncompleteBody"))
            return
        }
        if let requiredPrefix, !requiredPrefix.isEmpty {
            let actual = (try? sink.readPrefix(length: requiredPrefix.count)) ?? Data()
            if actual != requiredPrefix {
                finish(.terminal(MediaTransferError(media: media, stage: .decode, reason: .invalidFormat, bytesRead: sink.bytesWritten, totalBytes: cursor.expectedTotalBytes, httpStatus: httpStatus)))
                return
            }
        }
        if sink.bytesWritten > lastEmitBytes {
            onProgress(MediaTransferProgress(
                transferId: transferId,
                media: media,
                stage: .transfer,
                bytesRead: sink.bytesWritten,
                totalBytes: cursor.expectedTotalBytes,
                attempt: attempt,
                resumedBytes: resumedBytes
            ))
        }
        finish(.completed(mime: finalMime, httpStatus: httpStatus))
    }

    private func classifyURLSessionError(_ error: Error, stage: MediaTransferStage) -> MediaFailureReason {
        if isPinMismatchError(error) { return .pinMismatch }
        let ns = error as NSError
        if ns.domain == NSURLErrorDomain {
            switch ns.code {
            case NSURLErrorCannotFindHost, NSURLErrorDNSLookupFailed:
                return .dnsFailed
            case NSURLErrorCannotConnectToHost, NSURLErrorNotConnectedToInternet, NSURLErrorInternationalRoamingOff:
                return .unreachable
            case NSURLErrorTimedOut:
                return stage == .request ? .connectTimeout : (stage == .ttfb ? .ttfbTimeout : .transferStall)
            case NSURLErrorNetworkConnectionLost:
                return .connectionReset
            default:
                return .ioError
            }
        }
        return .ioError
    }
}
