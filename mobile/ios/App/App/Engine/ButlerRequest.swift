import Foundation

public let MAX_BUTLER_RESPONSE_BYTES = 512 * 1024
public let BUTLER_MODEL_TIMEOUT_SECONDS: TimeInterval = 90

public struct ButlerRouteSpec {
    public let method: String
    public let path: String
    public let readOnly: Bool
    public let modelCall: Bool

    public init(method: String, path: String, readOnly: Bool, modelCall: Bool) {
        self.method = method
        self.path = path
        self.readOnly = readOnly
        self.modelCall = modelCall
    }
}

public struct ButlerError: Error, LocalizedError {
    public let code: String
    public let message: String
    public let httpStatus: Int

    public init(code: String, message: String, httpStatus: Int = 0) {
        self.code = code
        self.message = message
        self.httpStatus = httpStatus
    }

    public var errorDescription: String? { message }
}

/// The WebView cannot specify a network destination or read the device cookie.
public struct ButlerRequest {
    public let gateway: String
    public let action: String
    public let spec: ButlerRouteSpec
    public let readOnly: Bool
    public let modelCall: Bool
    public let bodyData: Data?

    private static let maxIdLength = 180
    private static let maxScopeLength = 512
    private static let maxWorkspaceLength = 200
    private static let maxRevisionLength = 120
    private static let maxViewIdLength = 128
    private static let maxAliasLength = 120
    private static let maxProjectLength = 120
    private static let maxFactKeyLength = 120
    private static let maxFactValueLength = 400
    private static let maxWatchNoteLength = 200
    private static let maxAlertKeyLength = 240
    private static let maxReasonLength = 120
    private static let maxWatchTriggers = 32
    private static let requestIdPattern = "^[A-Za-z0-9_-]{8,36}$"

    private static let allowedAgents: Set<String> = ["codex", "claude", "antigravity"]
    private static let allowedIntentHintKinds: Set<String> = ["status", "brief", "read"]
    private static let allowedMemoryAliasActions: Set<String> = ["add", "remove", "set_primary"]
    private static let allowedMemoryFactActions: Set<String> = ["add", "update", "remove"]
    private static let allowedMemoryFactCategories: Set<String> = ["preference", "focus", "fact"]
    private static let allowedMemoryClearScopes: Set<String> = ["all", "dossiers", "facts", "aliases"]
    private static let allowedWatchTriggers: Set<String> = [
        "completed",
        "background_finished",
        "waiting",
        "failed",
        "disconnected",
    ]

    public static let routes: [String: ButlerRouteSpec] = [
        "status": ButlerRouteSpec(method: "GET", path: "api/butler/status", readOnly: true, modelCall: false),
        "sync": ButlerRouteSpec(method: "POST", path: "api/butler/sync", readOnly: true, modelCall: false),
        "verify": ButlerRouteSpec(method: "POST", path: "api/butler/verify", readOnly: true, modelCall: false),
        "clear": ButlerRouteSpec(method: "POST", path: "api/butler/clear", readOnly: false, modelCall: false),
        "ask": ButlerRouteSpec(method: "POST", path: "api/butler/ask", readOnly: false, modelCall: true),
        "vision": ButlerRouteSpec(method: "POST", path: "api/butler/vision", readOnly: false, modelCall: true),
        "memory": ButlerRouteSpec(method: "GET", path: "api/butler/memory", readOnly: true, modelCall: false),
        "memory_alias": ButlerRouteSpec(method: "POST", path: "api/butler/memory/alias", readOnly: false, modelCall: false),
        "memory_fact": ButlerRouteSpec(method: "POST", path: "api/butler/memory/fact", readOnly: false, modelCall: false),
        "memory_clear": ButlerRouteSpec(method: "POST", path: "api/butler/memory/clear", readOnly: false, modelCall: false),
        "radar": ButlerRouteSpec(method: "GET", path: "api/butler/radar", readOnly: true, modelCall: false),
        "watch": ButlerRouteSpec(method: "POST", path: "api/butler/watch", readOnly: false, modelCall: false),
        "watch_remove": ButlerRouteSpec(method: "POST", path: "api/butler/watch/remove", readOnly: false, modelCall: false),
        "watch_ack": ButlerRouteSpec(method: "POST", path: "api/butler/watch/ack", readOnly: false, modelCall: false),
        "watch_mute": ButlerRouteSpec(method: "POST", path: "api/butler/watch/mute", readOnly: false, modelCall: false),
        "tasks": ButlerRouteSpec(method: "GET", path: "api/butler/tasks", readOnly: true, modelCall: false),
        "task_cancel": ButlerRouteSpec(method: "POST", path: "api/butler/tasks/cancel", readOnly: false, modelCall: false),
    ]

    public init(options: [String: Any]) throws {
        self.gateway = try Self.requiredString(options, key: "gateway")
        let images = try Self.optionalArray(options, key: "images")
        let mode = try Self.optionalString(options, key: "mode")

        let resolvedAction: String
        switch mode {
        case nil:
            resolvedAction = (images?.isEmpty == false) ? "vision" : "ask"
        case "ask", "vision":
            throw ButlerError(code: "invalid_input", message: "unsupported butler mode")
        case let value?:
            guard Self.routes[value] != nil else {
                throw ButlerError(code: "invalid_input", message: "unsupported butler mode")
            }
            resolvedAction = value
        }

        guard let routeSpec = Self.routes[resolvedAction] else {
            throw ButlerError(code: "invalid_input", message: "unsupported butler mode")
        }

        self.action = resolvedAction
        self.spec = routeSpec
        self.readOnly = routeSpec.readOnly
        self.modelCall = routeSpec.modelCall

        switch routeSpec.method {
        case "GET":
            self.bodyData = nil
        case "POST":
            let payload = try Self.buildPostBody(action: resolvedAction, options: options, images: images)
            self.bodyData = try JSONSerialization.data(withJSONObject: payload)
        default:
            throw ButlerError(code: "invalid_input", message: "unsupported butler method")
        }
    }

    public func buildURLRequest(url: URL, cookie: String) -> URLRequest {
        var req = URLRequest(url: url)
        req.httpMethod = spec.method
        req.setValue(cookie, forHTTPHeaderField: "Cookie")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let bodyData {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyData
        }
        return req
    }

    public func consume(statusCode: Int, data: Data) throws -> [String: Any] {
        if data.count > MAX_BUTLER_RESPONSE_BYTES {
            throw ButlerError(
                code: "response_too_large",
                message: "管家回复过长，请缩小查询范围。",
                httpStatus: statusCode
            )
        }
        let parsed = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
        if (200...299).contains(statusCode) {
            guard let parsed else {
                throw ButlerError(
                    code: "bad_format",
                    message: "管家回复格式异常，请换一种说法重试。",
                    httpStatus: statusCode
                )
            }
            return parsed
        }
        throw httpError(status: statusCode, data: parsed)
    }

    public func httpError(status: Int, data: [String: Any]?) -> ButlerError {
        let rawCode = Self.extractErrorCode(data)
        if status == 413 {
            switch rawCode {
            case "text_too_long":
                return ButlerError(code: "text_too_long", message: "消息内容过长，请精简后再发。", httpStatus: 413)
            case "context_too_long":
                return ButlerError(code: "context_too_long", message: "上下文较长，建议清空管家对话后重试。", httpStatus: 413)
            case "images_too_large":
                return ButlerError(code: "images_too_large", message: "图片太大，请少选几张或压缩后再试。", httpStatus: 413)
            default:
                return ButlerError(code: "payload_too_large", message: "请求内容过大，请精简内容或图片后再试。", httpStatus: 413)
            }
        }
        switch rawCode {
        case "text_too_long":
            return ButlerError(code: "text_too_long", message: "消息内容过长，请精简后再发。", httpStatus: status)
        case "context_too_long":
            return ButlerError(code: "context_too_long", message: "上下文较长，建议清空管家对话后重试。", httpStatus: status)
        case "images_too_large":
            return ButlerError(code: "images_too_large", message: "图片太大，请少选几张或压缩后再试。", httpStatus: status)
        case "payload_too_large":
            return ButlerError(code: "payload_too_large", message: "请求内容过大，请精简内容或图片后再试。", httpStatus: status)
        case "auth_required":
            return ButlerError(
                code: "auth_required",
                message: "电脑端管家模型登录已失效，请在电脑检查 WorkBuddy / DSH 登录状态。",
                httpStatus: status
            )
        case "quota_exceeded":
            return ButlerError(
                code: "quota_exceeded",
                message: "管家模型额度暂不可用或已达上限，请稍后再试。",
                httpStatus: status
            )
        case "timeout":
            return ButlerError(code: "timeout", message: "管家思考超时，请稍后重试或缩小查询范围。", httpStatus: status)
        case "cancelled":
            return ButlerError(code: "cancelled", message: "管家请求已取消，未自动重试。", httpStatus: status)
        case "dsh_missing", "missing":
            return ButlerError(
                code: "dsh_missing",
                message: "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。",
                httpStatus: status
            )
        case "disabled":
            return ButlerError(code: "disabled", message: "电脑已关闭管家。", httpStatus: status)
        case "bad_format", "invalid_reply":
            return ButlerError(code: "bad_format", message: "管家回复格式异常，请换一种说法重试。", httpStatus: status)
        case "unavailable", "model_failed", "vision_failed":
            return ButlerError(code: "unavailable", message: "电脑端管家模型暂时不可用，请稍后重试。", httpStatus: status)
        case "busy":
            return ButlerError(code: "busy", message: "上一条提问还在处理，请稍后再试。", httpStatus: status)
        case "expired", "unauthorized":
            return ButlerError(code: "expired", message: "配对已失效，请重新连接电脑。", httpStatus: status)
        case "invalid_input":
            return ButlerError(code: "invalid_input", message: "请检查图片或提问内容。", httpStatus: status)
        case "memory_rejected_sensitive":
            return ButlerError(
                code: "memory_rejected_sensitive",
                message: "为保护隐私，管家不会保存凭据、令牌或敏感路径。",
                httpStatus: status
            )
        case "watch_limit_reached":
            return ButlerError(
                code: "watch_limit_reached",
                message: "活跃盯办已达上限，请先取消不需要的盯办。",
                httpStatus: status
            )
        case "ambiguous_alias":
            return ButlerError(code: "ambiguous_alias", message: "同名目标有多个候选，请先明确指定。", httpStatus: status)
        case "op_conflict":
            return ButlerError(code: "op_conflict", message: "该操作已绑定到其他会话，请刷新后重试。", httpStatus: status)
        case "directory_unverifiable":
            return ButlerError(
                code: "directory_unverifiable",
                message: "当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。",
                httpStatus: status
            )
        default:
            switch status {
            case 400:
                return ButlerError(code: "invalid_input", message: "请检查图片或提问内容。", httpStatus: status)
            case 401:
                return ButlerError(code: "expired", message: "配对已失效，请重新连接电脑。", httpStatus: status)
            case 403, 404:
                return ButlerError(code: "gateway_unsupported", message: "请将电脑端 AgentRelay 更新至最新版本。", httpStatus: status)
            case 422:
                return ButlerError(code: "bad_format", message: "管家回复格式异常，请换一种说法重试。", httpStatus: status)
            case 429:
                return ButlerError(code: "busy", message: "上一条提问还在处理，请稍后再试。", httpStatus: status)
            case 502:
                return ButlerError(code: "unavailable", message: "电脑端管家模型暂时不可用，请稍后重试。", httpStatus: status)
            case 503:
                return ButlerError(code: "dsh_missing", message: "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。", httpStatus: status)
            case 504:
                return ButlerError(code: "timeout", message: "管家思考超时，请稍后重试或缩小查询范围。", httpStatus: status)
            default:
                return ButlerError(code: "unavailable", message: "暂时无法读取管家回复。", httpStatus: status)
            }
        }
    }

    private static func buildPostBody(
        action: String,
        options: [String: Any],
        images: [Any]?
    ) throws -> [String: Any] {
        switch action {
        case "ask", "vision":
            var dict: [String: Any] = [:]
            if let style = try optionalString(options, key: "style") { dict["style"] = style }
            if let text = try optionalString(options, key: "text") { dict["text"] = text }
            if let previous = try optionalArray(options, key: "previous") { dict["previous"] = previous }
            if let pinned = try optionalObject(options, key: "pinned") {
                dict["pinned"] = try sanitizeThreadRef(pinned, allowFresh: false)
            }
            if let openedFrom = try optionalObject(options, key: "openedFrom") {
                dict["openedFrom"] = try sanitizeThreadRef(openedFrom, allowFresh: true)
            }
            if let explicitPin = try optionalObject(options, key: "explicitPin") {
                dict["explicitPin"] = try sanitizeThreadRef(explicitPin, allowFresh: false)
            }
            if let viewId = try optionalViewId(options, key: "activeViewId") { dict["activeViewId"] = viewId }
            if let intentHint = try optionalObject(options, key: "intentHint") {
                dict["intentHint"] = try sanitizeIntentHint(intentHint)
            }
            if let requestId = try optionalRequestId(options, key: "requestId") { dict["requestId"] = requestId }
            if action == "vision", let images { dict["images"] = images }
            return dict

        case "sync":
            var dict: [String: Any] = [:]
            if let requestId = try optionalRequestId(options, key: "requestId") { dict["requestId"] = requestId }
            return dict

        case "clear":
            return [:]

        case "verify":
            guard let target = try optionalObject(options, key: "target") else {
                throw ButlerError(code: "invalid_input", message: "missing verify target")
            }
            return ["target": try sanitizeVerifyTarget(target)]

        case "memory_alias":
            return try sanitizeMemoryAliasPayload(options)

        case "memory_fact":
            return try sanitizeMemoryFactPayload(options)

        case "memory_clear":
            return try sanitizeMemoryClearPayload(options)

        case "watch":
            return try sanitizeWatchPayload(options)

        case "watch_remove", "watch_ack", "watch_mute":
            return try sanitizeWatchMutationPayload(action: action, options: options)

        case "task_cancel":
            return try sanitizeTaskCancelPayload(options)

        default:
            throw ButlerError(code: "invalid_input", message: "unsupported butler mode")
        }
    }

    private static func extractErrorCode(_ data: [String: Any]?) -> String? {
        guard let data else { return nil }
        if let direct = (data["code"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !direct.isEmpty {
            return direct
        }
        if let rawErrorStr = data["error"] as? String {
            let trimmed = rawErrorStr.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if !trimmed.isEmpty { return trimmed }
        } else if let rawErrorObj = data["error"] as? [String: Any],
                  let nested = (rawErrorObj["code"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
                  !nested.isEmpty {
            return nested
        }
        if let reason = (data["reason"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
           !reason.isEmpty {
            return reason
        }
        return nil
    }

    private static func requiredString(_ obj: [String: Any], key: String, maxLength: Int = Int.max) throws -> String {
        guard let value = obj[key] as? String,
              !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
              value.count <= maxLength else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalString(_ obj: [String: Any], key: String, maxLength: Int = Int.max) throws -> String? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let value = obj[key] as? String, value.count <= maxLength else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalViewId(_ obj: [String: Any], key: String) throws -> String? {
        guard let value = try optionalString(obj, key: key, maxLength: maxViewIdLength) else { return nil }
        if value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
        if containsControlScalar(value) {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalAlertKey(_ obj: [String: Any], key: String) throws -> String? {
        guard let value = try optionalString(obj, key: key, maxLength: maxAlertKeyLength) else { return nil }
        if containsControlScalar(value) {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    private static func optionalRequestId(_ obj: [String: Any], key: String) throws -> String? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let value = obj[key] as? String,
              matchesFullRegex(value, pattern: requestIdPattern) else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalBool(_ obj: [String: Any], key: String) throws -> Bool? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let value = strictJSONBool(obj[key]) else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalNonNegativeInt64(_ obj: [String: Any], key: String) throws -> Int64? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let value = strictJSONInt64(obj[key]), value >= 0 else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return value
    }

    private static func optionalRevision(_ obj: [String: Any], key: String) throws -> Any? {
        guard hasNonNullKey(obj, key) else { return nil }
        let raw = obj[key]
        if let str = raw as? String {
            if str.count > maxRevisionLength {
                throw ButlerError(code: "invalid_input", message: "\(key) too long")
            }
            return str
        }
        if let num = raw as? NSNumber,
           CFGetTypeID(num) != CFBooleanGetTypeID(),
           num.doubleValue.isFinite {
            return num
        }
        throw ButlerError(code: "invalid_input", message: "invalid \(key)")
    }

    private static func optionalArray(_ obj: [String: Any], key: String) throws -> [Any]? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let arr = obj[key] as? [Any] else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return arr
    }

    private static func optionalObject(_ obj: [String: Any], key: String) throws -> [String: Any]? {
        guard hasNonNullKey(obj, key) else { return nil }
        guard let dict = obj[key] as? [String: Any] else {
            throw ButlerError(code: "invalid_input", message: "invalid \(key)")
        }
        return dict
    }

    private static func sanitizeThreadRef(_ ref: [String: Any], allowFresh: Bool) throws -> [String: Any] {
        let agent = try requiredString(ref, key: "agent", maxLength: 32)
        guard allowedAgents.contains(agent) else {
            throw ButlerError(code: "invalid_input", message: "invalid agent")
        }
        let id = try requiredString(ref, key: "id", maxLength: maxIdLength)
        var out: [String: Any] = ["agent": agent, "id": id]
        if let scope = try optionalString(ref, key: "scope", maxLength: maxScopeLength) {
            out["scope"] = scope
        }
        if allowFresh, let fresh = try optionalBool(ref, key: "fresh") {
            out["fresh"] = fresh
        }
        return out
    }

    private static func sanitizeVerifyTarget(_ target: [String: Any]) throws -> [String: Any] {
        var out = try sanitizeThreadRef(target, allowFresh: false)
        if let workspace = try optionalString(target, key: "workspace", maxLength: maxWorkspaceLength) {
            out["workspace"] = workspace
        }
        if let revision = try optionalRevision(target, key: "revision") {
            out["revision"] = revision
        }
        return out
    }

    private static func sanitizeMemoryAliasPayload(_ options: [String: Any]) throws -> [String: Any] {
        let aliasAction = try requiredString(options, key: "action", maxLength: 32)
        guard allowedMemoryAliasActions.contains(aliasAction) else {
            throw ButlerError(code: "invalid_input", message: "invalid memory_alias action")
        }
        let id = try optionalString(options, key: "id", maxLength: maxIdLength)
        let alias: String?
        if aliasAction == "remove", let id, !id.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            alias = try optionalString(options, key: "alias", maxLength: maxAliasLength)
        } else {
            alias = try requiredString(options, key: "alias", maxLength: maxAliasLength)
        }
        let target: [String: Any]?
        if aliasAction == "remove" {
            target = try optionalObject(options, key: "target").map(sanitizeVerifyTarget)
        } else {
            guard let rawTarget = try optionalObject(options, key: "target") else {
                throw ButlerError(code: "invalid_input", message: "missing memory_alias target")
            }
            target = try sanitizeVerifyTarget(rawTarget)
        }
        var out: [String: Any] = ["action": aliasAction]
        if let alias { out["alias"] = alias }
        if let project = try optionalString(options, key: "project", maxLength: maxProjectLength) {
            out["project"] = project
        }
        if let target { out["target"] = target }
        if let id { out["id"] = id }
        return out
    }

    private static func sanitizeMemoryFactPayload(_ options: [String: Any]) throws -> [String: Any] {
        let factAction = try requiredString(options, key: "action", maxLength: 32)
        guard allowedMemoryFactActions.contains(factAction) else {
            throw ButlerError(code: "invalid_input", message: "invalid memory_fact action")
        }
        let category = try optionalString(options, key: "category", maxLength: 32)
        if let category, !allowedMemoryFactCategories.contains(category) {
            throw ButlerError(code: "invalid_input", message: "invalid memory_fact category")
        }
        var out: [String: Any] = ["action": factAction]
        if let id = try optionalString(options, key: "id", maxLength: maxIdLength) { out["id"] = id }
        if let category { out["category"] = category }
        if let key = try optionalString(options, key: "key", maxLength: maxFactKeyLength) { out["key"] = key }
        if let value = try optionalString(options, key: "value", maxLength: maxFactValueLength) { out["value"] = value }
        return out
    }

    private static func sanitizeMemoryClearPayload(_ options: [String: Any]) throws -> [String: Any] {
        var out: [String: Any] = [:]
        if let scope = try optionalString(options, key: "scope", maxLength: 32) {
            guard allowedMemoryClearScopes.contains(scope) else {
                throw ButlerError(code: "invalid_input", message: "invalid memory_clear scope")
            }
            out["scope"] = scope
        }
        return out
    }

    private static func sanitizeWatchTriggers(_ raw: [Any]) throws -> [String] {
        if raw.count > maxWatchTriggers {
            throw ButlerError(code: "invalid_input", message: "too many watch triggers")
        }
        var out: [String] = []
        out.reserveCapacity(raw.count)
        for item in raw {
            guard let value = item as? String, allowedWatchTriggers.contains(value) else {
                throw ButlerError(code: "invalid_input", message: "invalid watch trigger")
            }
            out.append(value)
        }
        return out
    }

    private static func sanitizeWatchPayload(_ options: [String: Any]) throws -> [String: Any] {
        guard let target = try optionalObject(options, key: "target") else {
            throw ButlerError(code: "invalid_input", message: "missing watch target")
        }
        var out: [String: Any] = ["target": try sanitizeVerifyTarget(target)]
        if let triggers = try optionalArray(options, key: "triggers") {
            out["triggers"] = try sanitizeWatchTriggers(triggers)
        }
        if let note = try optionalString(options, key: "note", maxLength: maxWatchNoteLength) { out["note"] = note }
        if let taskId = try optionalString(options, key: "taskId", maxLength: maxIdLength) { out["taskId"] = taskId }
        if let opId = try optionalString(options, key: "opId", maxLength: maxIdLength) { out["opId"] = opId }
        return out
    }

    private static func sanitizeWatchMutationPayload(action: String, options: [String: Any]) throws -> [String: Any] {
        var out: [String: Any] = [:]
        if let watchId = try optionalString(options, key: "watchId", maxLength: maxIdLength) {
            out["watchId"] = watchId
        }
        if let target = try optionalObject(options, key: "target") {
            out["target"] = try sanitizeThreadRef(target, allowFresh: false)
        }
        if action == "watch_ack", let alertKey = try optionalAlertKey(options, key: "alertKey") {
            out["alertKey"] = alertKey
        }
        if action == "watch_mute" {
            if let muted = try optionalBool(options, key: "muted") { out["muted"] = muted }
            if let ttlMs = try optionalNonNegativeInt64(options, key: "ttlMs") { out["ttlMs"] = ttlMs }
        }
        return out
    }

    private static func sanitizeTaskCancelPayload(_ options: [String: Any]) throws -> [String: Any] {
        let taskId = try requiredString(options, key: "taskId", maxLength: maxIdLength)
        var out: [String: Any] = ["taskId": taskId]
        if let reason = try optionalString(options, key: "reason", maxLength: maxReasonLength) {
            out["reason"] = reason
        }
        return out
    }

    private static func sanitizeIntentHint(_ hint: [String: Any]) throws -> [String: Any] {
        let kind = try requiredString(hint, key: "kind", maxLength: 16)
        guard allowedIntentHintKinds.contains(kind) else {
            throw ButlerError(code: "invalid_input", message: "invalid intentHint kind")
        }
        var out: [String: Any] = ["kind": kind]
        switch kind {
        case "status", "brief":
            if let filter = try optionalString(hint, key: "filter", maxLength: 32),
               !filter.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                out["filter"] = filter
            }
            if let agent = try optionalString(hint, key: "agent", maxLength: 32) {
                if !agent.isEmpty && !allowedAgents.contains(agent) {
                    throw ButlerError(code: "invalid_input", message: "invalid intentHint agent")
                }
                out["agent"] = agent
            }
        case "read":
            guard let target = try optionalObject(hint, key: "target") else {
                throw ButlerError(code: "invalid_input", message: "missing intentHint target")
            }
            out["target"] = try sanitizeThreadRef(target, allowFresh: false)
        default:
            break
        }
        return out
    }
}

public func shouldClearPairedSession(httpStatus: Int, errorCode: String?) -> Bool {
    guard httpStatus == 401 else { return false }
    let normalized = (errorCode ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return normalized.isEmpty || normalized == "expired" || normalized == "unauthorized"
}

public func butlerFailurePayload(_ error: Error) -> (message: String, code: String) {
    if let butler = error as? ButlerError {
        return (butler.message, butler.code)
    }
    if isPinMismatchError(error) {
        return ("电脑证书指纹不匹配，请核对配对身份。", "pin_mismatch")
    }
    return ("电脑连接暂时中断。管家没有自动重发提问。", "network_error")
}
