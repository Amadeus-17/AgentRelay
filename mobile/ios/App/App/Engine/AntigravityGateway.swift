import Foundation

public enum AntigravityAction: String, CaseIterable {
    case status
    case projects
    case create
    case list
    case history
    case usage
    case quota
    case control
    case controlSubmit
    case controlOperation
    case send
    case uploadImage
    case stopNext
    case operation
}

public struct AntigravityFailure: Error, LocalizedError {
    public let code: String
    public let message: String
    public let definite: Bool
    public let httpStatus: Int?

    public init(
        code: String,
        message: String,
        definite: Bool = true,
        httpStatus: Int? = nil
    ) {
        self.code = code
        self.message = message
        self.definite = definite
        self.httpStatus = httpStatus
    }

    public var errorDescription: String? { message }
}

internal let antigravityUUIDPattern = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"

internal func matchesFullRegex(_ value: String, pattern: String) -> Bool {
    guard let regex = try? NSRegularExpression(pattern: pattern) else { return false }
    let range = NSRange(value.startIndex..<value.endIndex, in: value)
    return regex.firstMatch(in: value, options: [], range: range) != nil
}

internal func strictJSONBool(_ value: Any?) -> Bool? {
    guard let number = value as? NSNumber else { return nil }
    guard CFGetTypeID(number) == CFBooleanGetTypeID() else { return nil }
    return number.boolValue
}

internal func strictJSONInt64(_ value: Any?) -> Int64? {
    guard let number = value as? NSNumber else { return nil }
    if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
    let asDouble = number.doubleValue
    guard asDouble.isFinite, floor(asDouble) == asDouble else { return nil }
    if asDouble < Double(Int64.min) || asDouble >= Double(Int64.max) { return nil }
    return number.int64Value
}

internal func strictJSONDouble(_ value: Any?) -> Double? {
    guard let number = value as? NSNumber else { return nil }
    if CFGetTypeID(number) == CFBooleanGetTypeID() { return nil }
    let asDouble = number.doubleValue
    guard asDouble.isFinite else { return nil }
    return asDouble
}

internal func hasNonNullKey(_ dict: [String: Any], _ key: String) -> Bool {
    guard let value = dict[key] else { return false }
    return !(value is NSNull)
}

internal func isControlScalar(_ scalar: Unicode.Scalar) -> Bool {
    scalar.value < 32 || scalar.value == 127
}

internal func containsControlScalar(_ value: String) -> Bool {
    value.unicodeScalars.contains(where: isControlScalar)
}

internal func isValidAntigravityUUID(_ value: String) -> Bool {
    matchesFullRegex(value, pattern: antigravityUUIDPattern)
}

public struct AntigravityRequest {
    public let action: AntigravityAction
    public let writes: Bool
    public let gateway: String
    public let httpMethod: String
    public let path: String
    public let queryItems: [URLQueryItem]
    public let bodyObject: [String: Any]?

    private let conversationId: String?
    private let projectId: String?
    private let opId: String?
    private let imageId: String?
    private let controlAction: String?
    private let mode: String?

    private static let conversationActions: Set<AntigravityAction> = [
        .history, .usage, .send, .stopNext, .control, .controlSubmit, .controlOperation,
    ]
    private static let writeActions: Set<AntigravityAction> = [
        .send, .stopNext, .create, .controlSubmit,
    ]
    private static let controlActions: Set<String> = ["send_model", "respond", "stop"]
    private static let sendModes: Set<String> = ["idle", "steer", "native", "queue"]
    private static let imageSendModes: Set<String> = ["idle", "native", "queue"]
    private static let imageMimeTypes: Set<String> = ["image/png", "image/jpeg", "image/webp"]
    private static let maxImages = 8
    private static let maxImagesBase64Length = 1_000_000
    private static let operationModes: Set<String> = ["idle", "steer", "native", "queue", "stop_next"]
    private static let operationStatuses: Set<String> = [
        "pending", "accepted", "applied", "state_changed", "unknown", "failed",
    ]
    private static let createModelIdPattern = "^[a-z0-9][a-z0-9._-]{0,95}$"
    private static let modelIdPattern = "^[A-Za-z0-9][A-Za-z0-9._:/+@-]{0,159}$"
    private static let tokenFields = ["inputTokens", "cacheReadTokens", "outputTokens"]
    private static let quotaDatePattern = "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$"
    private static let quotaMinutes: Set<Double> = [300.0, 10080.0]

    public init(action: AntigravityAction, options: [String: Any]) throws {
        self.action = action
        let isWrite = Self.writeActions.contains(action)
        self.writes = isWrite
        self.gateway = try Self.requiredString(options, key: "gateway", maxLength: 1024)

        let convId: String? = Self.conversationActions.contains(action)
            ? try Self.requiredUUID(options, key: "conversationId")
            : nil
        self.conversationId = convId

        // A project ID on an operation lookup is a local assertion, not an HTTP query parameter.
        let projId: String? = (action == .create || (action == .operation && options.keys.contains("projectId")))
            ? try Self.requiredUUID(options, key: "projectId")
            : nil
        self.projectId = projId

        let operationId: String? = (action == .operation || action == .controlOperation || isWrite)
            ? try Self.requiredUUID(options, key: "opId")
            : nil
        self.opId = operationId

        let imgId: String? = (action == .uploadImage)
            ? try Self.requiredUUID(options, key: "imageId")
            : nil
        self.imageId = imgId

        let ctrlAction: String?
        if action == .controlSubmit || action == .controlOperation {
            let value = try Self.requiredString(options, key: "action", maxLength: 16)
            guard Self.controlActions.contains(value) else { throw Self.invalid() }
            ctrlAction = value
        } else {
            ctrlAction = nil
        }
        self.controlAction = ctrlAction

        let resolvedMode: String?
        switch action {
        case .send:
            let value = try Self.requiredString(options, key: "mode", maxLength: 6)
            guard Self.sendModes.contains(value) else { throw Self.invalid() }
            resolvedMode = value
        case .stopNext:
            resolvedMode = "stop_next"
        case .create:
            resolvedMode = "create"
        default:
            resolvedMode = nil
        }
        self.mode = resolvedMode

        let parsedImages: [[String: Any]]?
        if options.keys.contains("images") {
            let allowed = (action == .send && resolvedMode.map { Self.imageSendModes.contains($0) } == true)
                || (action == .controlSubmit && ctrlAction == "send_model")
            guard allowed else { throw Self.invalid() }
            parsedImages = try Self.parseImages(options)
        } else {
            parsedImages = nil
        }

        let builtBody: [String: Any]?
        switch action {
        case .send:
            let revision = try Self.requiredString(options, key: "revision", maxLength: 128)
            // The global catalogue binds a native send to the verified conversation ID.
            if resolvedMode == "native" && revision != convId {
                throw Self.invalid()
            }
            var dict: [String: Any] = [
                "opId": operationId!,
                "mode": resolvedMode!,
                "revision": revision,
                "text": try Self.requiredPrompt(options, allowEmpty: parsedImages != nil),
            ]
            if let parsedImages {
                dict["images"] = parsedImages
            }
            builtBody = dict

        case .create:
            var dict: [String: Any] = [
                "opId": operationId!,
                "text": try Self.requiredPrompt(options, allowEmpty: false),
            ]
            if options.keys.contains("model") {
                let model = try Self.requiredString(options, key: "model", maxLength: 96)
                guard matchesFullRegex(model, pattern: Self.createModelIdPattern) else { throw Self.invalid() }
                dict["model"] = model
            }
            builtBody = dict

        case .stopNext:
            let revision = try Self.requiredUUID(options, key: "revision")
            builtBody = [
                "opId": operationId!,
                "revision": revision,
                "how": "next_invocation",
            ]

        case .controlSubmit:
            let revision = try Self.requiredString(options, key: "revision", maxLength: 128)
            var dict: [String: Any] = [
                "opId": operationId!,
                "revision": revision,
                "action": ctrlAction!,
            ]
            if options.keys.contains("stateVersion") {
                dict["stateVersion"] = try Self.requiredUUID(options, key: "stateVersion")
            }
            switch ctrlAction {
            case "send_model":
                let model = try Self.requiredString(options, key: "model", maxLength: 160)
                guard matchesFullRegex(model, pattern: Self.modelIdPattern) else { throw Self.invalid() }
                dict["model"] = model
                dict["text"] = try Self.requiredPrompt(options, allowEmpty: parsedImages != nil)
                if let parsedImages {
                    dict["images"] = parsedImages
                }
            case "respond":
                let rawRequest = options["requestId"]
                let validRequest: Any
                if let reqStr = rawRequest as? String,
                   !reqStr.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                   reqStr.count <= 128 {
                    validRequest = reqStr
                } else if let reqInt = strictJSONInt64(rawRequest),
                          reqInt >= 0,
                          reqInt <= 9_007_199_254_740_991 {
                    validRequest = reqInt
                } else {
                    throw Self.invalid()
                }
                guard let resultObj = options["result"] as? [String: Any],
                      let serialized = try? JSONSerialization.data(withJSONObject: resultObj),
                      let resultStr = String(data: serialized, encoding: .utf8),
                      resultStr.count <= 32_768 else {
                    throw Self.invalid()
                }
                dict["requestId"] = validRequest
                dict["result"] = resultObj
            default:
                break
            }
            builtBody = dict

        case .uploadImage:
            guard let mimeType = options["mimeType"] as? String,
                  Self.imageMimeTypes.contains(mimeType),
                  let data = options["data"] as? String,
                  !data.isEmpty,
                  data.count <= Self.maxImagesBase64Length,
                  Self.isBase64(data) else {
                throw Self.invalid()
            }
            var rawName = ""
            if hasNonNullKey(options, "name") {
                guard let str = options["name"] as? String,
                      str.count <= 180,
                      !containsControlScalar(str) else {
                    throw Self.invalid()
                }
                rawName = str
            }
            var dict: [String: Any] = [
                "mimeType": mimeType,
                "data": data,
            ]
            if !rawName.isEmpty {
                dict["name"] = rawName
            }
            builtBody = dict

        default:
            builtBody = nil
        }
        self.bodyObject = builtBody
        self.httpMethod = builtBody != nil ? "POST" : "GET"

        let isList = action == .list || action == .history
        var items: [URLQueryItem] = []
        if isList, hasNonNullKey(options, "limit") {
            guard let value = strictJSONInt64(options["limit"]), value >= 1, value <= 100 else {
                throw Self.invalid()
            }
            items.append(URLQueryItem(name: "limit", value: String(value)))
        }
        let cursorKey = action == .list ? "cursor" : "before"
        if isList, hasNonNullKey(options, cursorKey) {
            let cursorVal = try Self.requiredString(options, key: cursorKey, maxLength: 4096)
            items.append(URLQueryItem(name: cursorKey, value: cursorVal))
        }
        if action == .usage && strictJSONBool(options["context"]) == true {
            items.append(URLQueryItem(name: "context", value: "1"))
        }
        self.queryItems = items

        let base = "api/providers/antigravity"
        switch action {
        case .status:
            self.path = "\(base)/status"
        case .projects:
            self.path = "\(base)/projects"
        case .create:
            self.path = "\(base)/projects/\(projId!)/conversations"
        case .list:
            self.path = "\(base)/conversations"
        case .history:
            self.path = "\(base)/conversations/\(convId!)/messages"
        case .usage:
            self.path = "\(base)/conversations/\(convId!)/usage"
        case .quota:
            self.path = "\(base)/quota"
        case .send:
            self.path = "\(base)/conversations/\(convId!)/send"
        case .stopNext:
            self.path = "\(base)/conversations/\(convId!)/stop"
        case .operation:
            self.path = "\(base)/operations/\(operationId!)"
        case .control, .controlSubmit:
            self.path = "\(base)/conversations/\(convId!)/control"
        case .controlOperation:
            self.path = "\(base)/conversations/\(convId!)/control/operations/\(operationId!)"
        case .uploadImage:
            self.path = "\(base)/images/\(imgId!)"
        }
    }

    public func buildURLRequest(url: URL, cookie: String) throws -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = httpMethod
        req.setValue(cookie, forHTTPHeaderField: "Cookie")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bodyObject {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = try JSONSerialization.data(withJSONObject: bodyObject)
        }
        return req
    }

    public func validates(_ payload: [String: Any]) -> Bool {
        guard (payload["provider"] as? String) == "antigravity" else { return false }
        if let conversationId, (payload["conversationId"] as? String) != conversationId { return false }
        if let opId, (payload["opId"] as? String) != opId { return false }
        if let mode, (payload["mode"] as? String) != mode { return false }

        if let projectId {
            guard (payload["mode"] as? String) == "create",
                  (payload["projectId"] as? String) == projectId,
                  let status = payload["status"] as? String,
                  Self.operationStatuses.contains(status) else {
                return false
            }
            if status == "applied" {
                guard let created = payload["conversationId"] as? String,
                      isValidAntigravityUUID(created),
                      created.lowercased() != projectId.lowercased() else {
                    return false
                }
                return true
            } else {
                return payload.keys.contains("conversationId") && payload["conversationId"] is NSNull
            }
        }

        switch action {
        case .status:
            guard let status = payload["status"] as? String,
                  ["ready", "offline", "unconfigured"].contains(status),
                  payload["capabilities"] is [String: Any] else { return false }
            return true
        case .projects, .list:
            return payload["data"] is [Any]
        case .create:
            return false
        case .history:
            return payload["items"] is [Any]
        case .usage:
            return Self.validUsage(payload)
        case .quota:
            return Self.validQuota(payload)
        case .control:
            guard let revision = payload["revision"] as? String,
                  !revision.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  revision.count <= 128,
                  payload["models"] is [Any],
                  payload["requests"] is [Any],
                  strictJSONBool(payload["canStop"]) != nil else { return false }
            return true
        case .controlSubmit, .controlOperation:
            guard (payload["action"] as? String) == controlAction,
                  let status = payload["status"] as? String,
                  Self.operationStatuses.contains(status) else { return false }
            return true
        case .send, .stopNext, .operation:
            guard let status = payload["status"] as? String,
                  Self.operationStatuses.contains(status),
                  let opMode = payload["mode"] as? String,
                  Self.operationModes.contains(opMode),
                  let cid = payload["conversationId"] as? String,
                  isValidAntigravityUUID(cid) else { return false }
            return true
        case .uploadImage:
            guard (payload["imageId"] as? String) == imageId,
                  let mime = payload["mimeType"] as? String,
                  Self.imageMimeTypes.contains(mime) else { return false }
            return true
        }
    }

    public func httpError(status: Int, payload: [String: Any]?) -> AntigravityFailure {
        let remote = (payload?["error"] as? [String: Any])?["code"] as? String
        func failure(_ code: String, _ text: String) -> AntigravityFailure {
            AntigravityFailure(code: code, message: text, definite: true, httpStatus: status)
        }
        switch status {
        case 400:
            return failure("INVALID_REQUEST", "Antigravity 请求参数无效。")
        case 401:
            return failure("SESSION_EXPIRED", "会话已失效，请重新配对。")
        case 403:
            return failure("forbidden", "此设备无权访问 Antigravity 请求的项目或会话。")
        case 404:
            switch action {
            case .status:
                return failure("GATEWAY_UNSUPPORTED", "此网关版本尚不支持 Antigravity。")
            case .projects:
                return failure("GATEWAY_UNSUPPORTED", "请升级电脑网关后再查看 Antigravity 项目。")
            case .quota:
                return failure("GATEWAY_UNSUPPORTED", "当前网关版本没有独立的 Antigravity 额度接口。")
            case .uploadImage:
                return failure("GATEWAY_UNSUPPORTED", "当前网关版本暂不支持独立上传图片。")
            case .create:
                return failure("project_not_verified", "这个 Antigravity 项目暂不可选，草稿已保留。")
            case .operation, .controlOperation:
                return failure("operation_not_found", "网关没有此操作的记录，请核对原对话。")
            default:
                return failure("not_found", "没有找到 Antigravity 原对话。")
            }
        case 409:
            switch remote {
            case "state_changed":
                return failure("state_changed", "电脑上的任务已变化，草稿已保留。")
            case "queue_full":
                return failure("queue_full", "这一轮已有一条排队消息，草稿已保留。")
            case "image_expired":
                return failure("image_expired", "图片附件缓存已过期，请重新发送。")
            default:
                return failure("conflict", "操作已被使用或目标有冲突，请核对原对话。")
            }
        case 422:
            switch remote {
            case "state_changed":
                return failure("state_changed", "电脑上的任务已变化，草稿已保留。")
            case "unsupported_text":
                return failure("unsupported_text", "Antigravity 不支持以连字符开头的消息，草稿已保留。")
            default:
                return failure("invalid_text", "Antigravity 无法接收这段内容，请调整后再试。")
            }
        case 429:
            return failure("RATE_LIMIT", "Antigravity 请求频繁，请稍后再试。")
        case 501:
            return failure("unsupported", "当前 Antigravity 适配器不支持此操作。")
        case 503:
            switch remote {
            case "unconfigured", "provider_unconfigured":
                return failure("unconfigured", "电脑上的 Antigravity 适配器尚未配置。")
            case "native_sender_unavailable":
                return failure("native_sender_unavailable", "电脑上的 Antigravity 发送程序未就绪，草稿已保留。")
            case "history_unavailable":
                return failure("history_unavailable", "暂时无法读取 Antigravity 原会话历史。")
            case "create_unavailable":
                return failure("create_unavailable", "电脑暂时无法新建 Antigravity 对话，草稿已保留。")
            case "provider_offline":
                return action == .create
                    ? unknownOperation(status: status)
                    : failure("offline", "暂时无法连接电脑上的 Antigravity。")
            default:
                return action == .create
                    ? unknownOperation(status: status)
                    : failure("offline", "暂时无法连接电脑上的 Antigravity。")
            }
        default:
            return writes
                ? unknownOperation(status: status)
                : failure("READ_FAILED", "暂时无法读取 Antigravity。")
        }
    }

    public func unknownOperation(status: Int? = nil) -> AntigravityFailure {
        AntigravityFailure(
            code: "OPERATION_UNKNOWN",
            message: "操作结果未确认。请先核对 Antigravity 原对话。",
            definite: false,
            httpStatus: status
        )
    }

    private static func validQuota(_ payload: [String: Any]) -> Bool {
        guard payload.keys.contains("quota") else { return false }
        let rawQuota = payload["quota"]
        if rawQuota is NSNull { return true }
        guard let quota = rawQuota as? [String: Any] else { return false }
        guard let observedAt = quota["observedAt"] as? String,
              matchesFullRegex(observedAt, pattern: quotaDatePattern) else { return false }
        guard let bars = quota["bars"] as? [Any], bars.count >= 1, bars.count <= 32 else { return false }
        for item in bars {
            guard let bar = item as? [String: Any],
                  let label = bar["label"] as? String,
                  !label.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  label.count <= 72,
                  !containsControlScalar(label),
                  let minutes = strictJSONDouble(bar["minutes"]),
                  quotaMinutes.contains(minutes),
                  let percent = strictJSONDouble(bar["usedPercent"]),
                  percent >= 0.0, percent <= 100.0 else {
                return false
            }
            if bar.keys.contains("resetsAt") {
                guard let reset = strictJSONInt64(bar["resetsAt"]),
                      reset >= 0, reset <= 9_007_199_254_740_991 else {
                    return false
                }
            }
        }
        return true
    }

    private static func validUsage(_ payload: [String: Any]) -> Bool {
        guard let model = payload["model"] else { return false }
        if !(model is NSNull) {
            guard let modelStr = model as? String,
                  matchesFullRegex(modelStr, pattern: modelIdPattern) else { return false }
        }
        guard let observedAt = payload["observedAt"] else { return false }
        if !(observedAt is NSNull) {
            guard let obsStr = observedAt as? String, obsStr.count <= 32 else { return false }
        }
        guard let countersRaw = payload["lastInvocation"] else { return false }
        if countersRaw is NSNull { return true }
        guard let counters = countersRaw as? [String: Any] else { return false }
        for name in tokenFields {
            guard let value = counters[name] else { return false }
            if !(value is NSNull) {
                guard let intVal = strictJSONInt64(value),
                      intVal >= 0, intVal <= 9_007_199_254_740_991 else {
                    return false
                }
            }
        }
        return true
    }

    private static func invalid() -> AntigravityFailure {
        AntigravityFailure(code: "INVALID_REQUEST", message: "Antigravity 请求参数无效。")
    }

    private static func requiredString(_ options: [String: Any], key: String, maxLength: Int) throws -> String {
        guard let value = options[key] as? String,
              !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              value.count <= maxLength else {
            throw invalid()
        }
        return value
    }

    private static func requiredUUID(_ options: [String: Any], key: String) throws -> String {
        let value = try requiredString(options, key: key, maxLength: 36)
        guard isValidAntigravityUUID(value) else { throw invalid() }
        return value.lowercased()
    }

    private static func requiredPrompt(_ options: [String: Any], allowEmpty: Bool = false) throws -> String {
        guard let value = options["text"] as? String else { throw invalid() }
        if value.count > 4000 || value.contains("\u{0000}") { throw invalid() }
        let blank = value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        if !allowEmpty && blank { throw invalid() }
        return (allowEmpty && blank) ? "" : value
    }

    private static func isBase64(_ value: String) -> Bool {
        if value.isEmpty { return false }
        let bytes = Array(value.utf8)
        var end = bytes.count
        var pad = 0
        while end > 0 && pad < 2 && bytes[end - 1] == UInt8(ascii: "=") {
            end -= 1
            pad += 1
        }
        if end == 0 { return false }
        for idx in 0..<end {
            let b = bytes[idx]
            let isUpper = b >= UInt8(ascii: "A") && b <= UInt8(ascii: "Z")
            let isLower = b >= UInt8(ascii: "a") && b <= UInt8(ascii: "z")
            let isDigit = b >= UInt8(ascii: "0") && b <= UInt8(ascii: "9")
            let isSym = b == UInt8(ascii: "+") || b == UInt8(ascii: "/")
            if !(isUpper || isLower || isDigit || isSym) { return false }
        }
        return true
    }

    private static func parseImages(_ options: [String: Any]) throws -> [[String: Any]] {
        guard let raw = options["images"] as? [Any],
              raw.count >= 1, raw.count <= maxImages else {
            throw invalid()
        }
        var sanitized: [[String: Any]] = []
        sanitized.reserveCapacity(raw.count)
        var totalBase64 = 0
        for item in raw {
            guard let entry = item as? [String: Any],
                  let mimeType = entry["mimeType"] as? String,
                  imageMimeTypes.contains(mimeType),
                  let data = entry["data"] as? String,
                  !data.isEmpty,
                  data.count <= maxImagesBase64Length else {
                throw invalid()
            }
            totalBase64 += data.count
            if totalBase64 > maxImagesBase64Length || !isBase64(data) {
                throw invalid()
            }
            var clean: [String: Any] = [
                "mimeType": mimeType,
                "data": data,
            ]
            if entry.keys.contains("name") {
                guard let name = entry["name"] as? String,
                      name.count <= 180,
                      !containsControlScalar(name) else {
                    throw invalid()
                }
                if !name.isEmpty {
                    clean["name"] = name
                }
            }
            sanitized.append(clean)
        }
        return sanitized
    }
}
