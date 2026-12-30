import BackgroundTasks
import Capacitor
import CryptoKit
import Foundation
import UIKit
import UserNotifications

// MARK: - Notification Models & Pure Trackers

internal struct NotificationConversationTarget {
    let gateway: String
    let provider: String
    let conversationId: String
    let scope: String?

    private static let codexIdRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,180}$")
    private static let uuidRegex = try! NSRegularExpression(
        pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )

    func isValid() -> Bool {
        guard !gateway.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        if let scope, scope.count > 512 { return false }
        let range = NSRange(conversationId.startIndex..<conversationId.endIndex, in: conversationId)
        switch provider {
        case "codex":
            return Self.codexIdRegex.firstMatch(in: conversationId, options: [], range: range) != nil
        case "claude", "antigravity":
            return Self.uuidRegex.firstMatch(in: conversationId, options: [], range: range) != nil
        default:
            return false
        }
    }

    func toJSObject() -> [String: Any] {
        var obj: [String: Any] = [
            "gateway": gateway,
            "provider": provider,
            "conversationId": conversationId,
        ]
        if let scope, !scope.isEmpty {
            obj["scope"] = scope
        }
        return obj
    }
}

private struct BackgroundAlertEvent {
    let kind: String
    let identity: String
    let threadId: String
}

private struct ButlerWatchEntry {
    let watchId: String
    let provider: String
    let threadId: String
    let scope: String?
    let title: String
    let triggers: Set<String>
    let watchEnabled: Bool
    let expiresAtMs: Int64
    let mutedUntilMs: Int64
}

private struct ButlerWatchNotification {
    let watchId: String
    let provider: String
    let threadId: String
    let scope: String?
    let title: String
    let canonicalKind: String
    let needsMeCategory: String?
    let alertKey: String
}

private struct ButlerWatchMuteResult {
    let provider: String
    let threadId: String
    let scope: String?
    let shouldCancelSlot: Bool
    let muted: Bool
    let removed: Bool
}

/// 60-second per-slot coalesce guard matching Android `NotificationAlertCoalescer`.
private final class NotificationAlertCoalescer {
    private let windowMs: Int64
    private var lastAlertOrder: [String] = []
    private var lastAlertAt: [String: Int64] = [:]

    init(windowMs: Int64 = 60_000) {
        self.windowMs = windowMs
    }

    func shouldAlertOnlyOnce(slotTag: String, nowMs: Int64) -> Bool {
        if let last = lastAlertAt[slotTag], nowMs >= last, nowMs - last < windowMs {
            return true
        }
        lastAlertOrder.removeAll { $0 == slotTag }
        lastAlertOrder.append(slotTag)
        lastAlertAt[slotTag] = nowMs
        while lastAlertOrder.count > 256 {
            let oldest = lastAlertOrder.removeFirst()
            lastAlertAt.removeValue(forKey: oldest)
        }
        return false
    }

    func resetSlot(_ slotTag: String) {
        lastAlertAt.removeValue(forKey: slotTag)
        lastAlertOrder.removeAll { $0 == slotTag }
    }

    func clear() {
        lastAlertAt.removeAll()
        lastAlertOrder.removeAll()
    }
}

/// Bounded Butler V3 watch & mute tracker ported from `ButlerWatchWork.kt`.
/// Never stores or emits raw prompts, tool inputs, approval bodies, or steer text.
private final class ButlerWatchTracker {
    static let permanentMute: Int64 = -1
    private static let maxClaimedAlerts = 256
    private static let maxWatchEntries = 128
    private static let maxAlertKeyLength = 256
    private static let defaultWatchTTLMs: Int64 = 24 * 60 * 60 * 1000
    private static let validProviders: Set<String> = ["codex", "claude", "antigravity"]
    static let validTriggers: Set<String> = ["completed", "background_finished", "waiting", "failed", "disconnected"]
    private static let validCategories: Set<String> = ["approval", "missing_info", "decision", "failed", "disconnected"]

    private var watchOrder: [String] = []
    private var watches: [String: ButlerWatchEntry] = [:]
    private var claimedOrder: [String] = []
    private var claimedSet: Set<String> = []

    func clear() {
        watchOrder.removeAll()
        watches.removeAll()
        claimedOrder.removeAll()
        claimedSet.removeAll()
    }

    func covers(provider: String, threadId: String, canonicalKind: String, nowMs: Int64, scope: String? = nil) -> Bool {
        guard let normProvider = Self.normalizeProvider(provider) else { return false }
        let normKind = Self.normalizeCanonicalKind(canonicalKind)
        guard Self.validTriggers.contains(normKind) else { return false }
        return matchingEntries(provider: normProvider, threadId: threadId, scope: scope).contains { entry in
            entry.watchEnabled && entry.expiresAtMs > nowMs && entry.triggers.contains(normKind)
        }
    }

    func isMuted(provider: String, threadId: String, nowMs: Int64, scope: String? = nil) -> Bool {
        guard let normProvider = Self.normalizeProvider(provider) else { return false }
        return matchingEntries(provider: normProvider, threadId: threadId, scope: scope).contains { entry in
            entry.mutedUntilMs == Self.permanentMute || entry.mutedUntilMs > nowMs
        }
    }

    func trackedSlots() -> [(provider: String, threadId: String)] {
        var seen = Set<String>()
        var result: [(String, String)] = []
        for key in watchOrder {
            guard let entry = watches[key] else { continue }
            let pairKey = "\(entry.provider)\u{0000}\(entry.threadId)"
            if seen.insert(pairKey).inserted {
                result.append((entry.provider, entry.threadId))
            }
        }
        return result
    }

    func applySnapshot(_ payload: [String: Any], nowMs: Int64) -> [ButlerWatchNotification] {
        let rows = (payload["watches"] as? [[String: Any]])
            ?? (payload["tasks"] as? [[String: Any]])
            ?? (payload["items"] as? [[String: Any]])
            ?? []
        var nextOrder: [String] = []
        var nextMap: [String: ButlerWatchEntry] = [:]
        var notifications: [ButlerWatchNotification] = []

        for row in rows {
            guard let entry = parseWatchEntry(row, nowMs: nowMs) else { continue }
            let key = entryKey(provider: entry.provider, threadId: entry.threadId, scope: entry.scope)
            if nextMap[key] == nil { nextOrder.append(key) }
            nextMap[key] = entry
            recordAckedAlert(row)
            if Self.boolValue(row["notify"]) == true {
                let rawReportKind = Self.firstNonBlank([
                    row["reportKind"], row["report_kind"], row["kind"], row["lifecycleState"], row["lifecycle_state"],
                ])?.lowercased() ?? ""
                if rawReportKind != "steer",
                   let notif = buildNotification(
                    payload: row,
                    fallback: row,
                    entry: entry,
                    provider: entry.provider,
                    threadId: entry.threadId,
                    scope: entry.scope,
                    rawReportKind: rawReportKind,
                    nowMs: nowMs
                   ) {
                    notifications.append(notif)
                }
            }
        }

        watchOrder = nextOrder
        watches = nextMap
        trimWatches(nowMs: nowMs)
        return notifications
    }

    func handleWatchEvent(_ payload: [String: Any], nowMs: Int64) -> ButlerWatchNotification? {
        let body = (payload["event"] as? [String: Any])
            ?? (payload["task"] as? [String: Any])
            ?? (payload["watch"] as? [String: Any])
            ?? payload
        let target = (body["target"] as? [String: Any]) ?? (payload["target"] as? [String: Any])

        guard let provider = Self.normalizeProvider(Self.firstNonBlank([
            body["agent"], body["provider"], target?["agent"], payload["agent"], payload["provider"],
        ])),
              let threadId = Self.firstNonBlank([
                body["threadId"], body["thread_id"], body["conversationId"], target?["id"],
                payload["threadId"], payload["thread_id"],
              ]) else {
            return nil
        }

        let scope = Self.sanitizeScope(Self.firstNonBlank([body["scope"], target?["scope"], payload["scope"]]))
        guard NotificationConversationTarget(gateway: "local", provider: provider, conversationId: threadId, scope: scope).isValid() else {
            return nil
        }

        let key = entryKey(provider: provider, threadId: threadId, scope: scope)
        let existing = watches[key]
        if Self.boolValue(body["removed"]) == true || Self.boolValue(payload["removed"]) == true {
            removeWatch(key: key)
            return nil
        }

        let updatedEntry = mergeWatchFromEvent(
            body: body,
            payload: payload,
            target: target,
            existing: existing,
            provider: provider,
            threadId: threadId,
            scope: scope,
            nowMs: nowMs
        )
        if let updatedEntry {
            putWatch(key: key, entry: updatedEntry)
            trimWatches(nowMs: nowMs)
        }
        recordAckedAlert(body)
        recordAckedAlert(payload)

        let rawReportKind = Self.firstNonBlank([
            body["reportKind"], body["report_kind"], body["kind"], body["eventKind"],
            payload["reportKind"], payload["report_kind"], payload["kind"],
        ])?.lowercased() ?? ""
        if rawReportKind == "steer" { return nil }

        let rawCanonical = Self.firstNonBlank([
            body["canonicalKind"], body["canonical_kind"], body["trigger"],
            payload["canonicalKind"], payload["trigger"],
            rawReportKind.isEmpty ? nil : rawReportKind,
            body["lifecycleState"], body["lifecycle_state"],
        ])?.lowercased() ?? ""
        if rawCanonical == "steer" { return nil }

        let shouldNotify: Bool
        if body["notify"] != nil {
            shouldNotify = Self.boolValue(body["notify"]) ?? false
        } else {
            shouldNotify = Self.boolValue(payload["notify"]) ?? false
        }
        guard shouldNotify else { return nil }

        return buildNotification(
            payload: body,
            fallback: payload,
            entry: updatedEntry ?? existing,
            provider: provider,
            threadId: threadId,
            scope: scope,
            rawReportKind: rawCanonical,
            nowMs: nowMs
        )
    }

    func applyMuted(_ payload: [String: Any], nowMs: Int64) -> ButlerWatchMuteResult? {
        let body = (payload["watch"] as? [String: Any]) ?? (payload["task"] as? [String: Any]) ?? payload
        let target = (body["target"] as? [String: Any]) ?? (payload["target"] as? [String: Any])
        let watchId = Self.firstNonBlank([
            body["watchId"], body["watch_id"], body["taskId"], body["task_id"], payload["watchId"], payload["taskId"],
        ])

        var provider = Self.normalizeProvider(Self.firstNonBlank([
            body["agent"], body["provider"], target?["agent"], payload["agent"], payload["provider"],
        ]))
        var threadId = Self.firstNonBlank([
            body["threadId"], body["thread_id"], body["conversationId"], target?["id"],
            payload["threadId"], payload["thread_id"],
        ])
        var scope = Self.sanitizeScope(Self.firstNonBlank([body["scope"], target?["scope"], payload["scope"]]))

        let matchedById: ButlerWatchEntry? = watchId.flatMap { id in
            watches.values.first { $0.watchId == id }
        }
        if provider == nil { provider = matchedById?.provider }
        if threadId == nil { threadId = matchedById?.threadId }
        if scope == nil { scope = matchedById?.scope }

        guard let resolvedProvider = provider, let resolvedThreadId = threadId else { return nil }
        guard NotificationConversationTarget(gateway: "local", provider: resolvedProvider, conversationId: resolvedThreadId, scope: scope).isValid() else {
            return nil
        }

        let key = entryKey(provider: resolvedProvider, threadId: resolvedThreadId, scope: scope)
        let removed = (Self.boolValue(body["removed"]) ?? false)
            || (Self.boolValue(payload["removed"]) ?? false)
            || (Self.boolValue(body["unwatched"]) ?? false)
            || (Self.boolValue(payload["unwatched"]) ?? false)
        if removed {
            removeWatch(key: key)
            if let watchId {
                let keysToRemove = watches.filter { $0.value.watchId == watchId }.map(\.key)
                for k in keysToRemove { removeWatch(key: k) }
            }
            return ButlerWatchMuteResult(
                provider: resolvedProvider,
                threadId: resolvedThreadId,
                scope: scope,
                shouldCancelSlot: true,
                muted: false,
                removed: true
            )
        }

        let mutedUntilRaw = Self.readOptionalInt64(body, keys: ["mutedUntilMs", "muted_until_ms"])
            ?? Self.readOptionalInt64(payload, keys: ["mutedUntilMs", "muted_until_ms"])
        let ttlMs = Self.readOptionalInt64(body, keys: ["ttlMs", "ttl_ms"])
            ?? Self.readOptionalInt64(payload, keys: ["ttlMs", "ttl_ms"])
        let hasMutedFlag = body["muted"] != nil || payload["muted"] != nil
        let mutedFlag: Bool
        if let explicit = Self.boolValue(body["muted"]) {
            mutedFlag = explicit
        } else if let explicit = Self.boolValue(payload["muted"]) {
            mutedFlag = explicit
        } else {
            mutedFlag = mutedUntilRaw != nil && (mutedUntilRaw == Self.permanentMute || mutedUntilRaw! > nowMs)
        }

        let resolvedMutedUntil: Int64
        if !mutedFlag && hasMutedFlag {
            resolvedMutedUntil = 0
        } else if mutedFlag {
            if mutedUntilRaw == Self.permanentMute {
                resolvedMutedUntil = Self.permanentMute
            } else if let raw = mutedUntilRaw, raw > nowMs {
                resolvedMutedUntil = raw
            } else if let ttl = ttlMs, ttl > 0 {
                resolvedMutedUntil = nowMs + ttl
            } else {
                resolvedMutedUntil = Self.permanentMute
            }
        } else {
            resolvedMutedUntil = 0
        }

        let existing = watches[key] ?? matchedById
        if resolvedMutedUntil == Self.permanentMute || resolvedMutedUntil > nowMs {
            let updated: ButlerWatchEntry
            if let existing {
                updated = ButlerWatchEntry(
                    watchId: existing.watchId,
                    provider: existing.provider,
                    threadId: existing.threadId,
                    scope: existing.scope,
                    title: existing.title,
                    triggers: existing.triggers,
                    watchEnabled: existing.watchEnabled,
                    expiresAtMs: existing.expiresAtMs,
                    mutedUntilMs: resolvedMutedUntil
                )
            } else {
                updated = ButlerWatchEntry(
                    watchId: watchId ?? "mute:\(resolvedProvider):\(resolvedThreadId)",
                    provider: resolvedProvider,
                    threadId: resolvedThreadId,
                    scope: scope,
                    title: Self.sanitizeSafeTitle(Self.firstNonBlank([body["title"], target?["title"]])),
                    triggers: [],
                    watchEnabled: false,
                    expiresAtMs: 0,
                    mutedUntilMs: resolvedMutedUntil
                )
            }
            putWatch(key: key, entry: updated)
            trimWatches(nowMs: nowMs)
            return ButlerWatchMuteResult(
                provider: resolvedProvider,
                threadId: resolvedThreadId,
                scope: scope,
                shouldCancelSlot: true,
                muted: true,
                removed: false
            )
        } else {
            if let existing {
                if existing.watchEnabled {
                    putWatch(
                        key: key,
                        entry: ButlerWatchEntry(
                            watchId: existing.watchId,
                            provider: existing.provider,
                            threadId: existing.threadId,
                            scope: existing.scope,
                            title: existing.title,
                            triggers: existing.triggers,
                            watchEnabled: existing.watchEnabled,
                            expiresAtMs: existing.expiresAtMs,
                            mutedUntilMs: 0
                        )
                    )
                } else {
                    removeWatch(key: key)
                }
            }
            return ButlerWatchMuteResult(
                provider: resolvedProvider,
                threadId: resolvedThreadId,
                scope: scope,
                shouldCancelSlot: false,
                muted: false,
                removed: false
            )
        }
    }

    func claimAlert(_ alertKey: String) -> Bool {
        let trimmed = alertKey.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty, trimmed.count <= Self.maxAlertKeyLength else { return false }
        if claimedSet.contains(trimmed) { return false }
        claimedSet.insert(trimmed)
        claimedOrder.append(trimmed)
        while claimedOrder.count > Self.maxClaimedAlerts {
            let oldest = claimedOrder.removeFirst()
            claimedSet.remove(oldest)
        }
        return true
    }

    private func buildNotification(
        payload: [String: Any],
        fallback: [String: Any],
        entry: ButlerWatchEntry?,
        provider: String,
        threadId: String,
        scope: String?,
        rawReportKind: String,
        nowMs: Int64
    ) -> ButlerWatchNotification? {
        if isMuted(provider: provider, threadId: threadId, nowMs: nowMs, scope: scope) { return nil }
        let inlineMuted = (Self.boolValue(payload["muted"]) ?? false) || (Self.boolValue(fallback["muted"]) ?? false)
        let inlineMutedUntil = Self.readOptionalInt64(payload, keys: ["mutedUntilMs", "muted_until_ms"])
            ?? Self.readOptionalInt64(fallback, keys: ["mutedUntilMs", "muted_until_ms"])
            ?? 0
        if inlineMuted || inlineMutedUntil == Self.permanentMute || inlineMutedUntil > nowMs { return nil }

        let kindInput = rawReportKind.isEmpty
            ? (Self.firstNonBlank([payload["lifecycleState"], payload["lifecycle_state"], fallback["lifecycleState"]]) ?? "")
            : rawReportKind
        let canonicalKind = Self.normalizeCanonicalKind(kindInput)
        guard Self.validTriggers.contains(canonicalKind) else { return nil }

        let watchId = Self.firstNonBlank([
            payload["watchId"], payload["watch_id"], payload["taskId"], payload["task_id"],
            fallback["watchId"], fallback["taskId"], entry?.watchId,
        ]) ?? "\(provider):\(threadId)"

        let revisionOrRunId = Self.firstNonBlank([
            payload["runId"], payload["run_id"], payload["revision"], payload["opId"],
            fallback["runId"], fallback["revision"],
        ])
        let alertKey = Self.firstNonBlank([
            payload["alertKey"], payload["alert_key"], payload["reportKey"], payload["report_key"],
            payload["lastReportKey"], payload["last_report_key"],
            fallback["alertKey"], fallback["reportKey"],
        ]) ?? revisionOrRunId.map { "\(watchId):\(canonicalKind):\($0)" }

        guard let resolvedAlertKey = alertKey, claimAlert(resolvedAlertKey) else { return nil }

        let target = (payload["target"] as? [String: Any]) ?? (fallback["target"] as? [String: Any])
        let safeTitle = Self.sanitizeSafeTitle(Self.firstNonBlank([
            payload["title"], payload["threadTitle"], target?["title"], fallback["title"], entry?.title,
        ]))
        let category = Self.sanitizeNeedsMeCategory(Self.firstNonBlank([
            payload["needsMeCategory"], payload["needs_me_category"], payload["category"],
            fallback["needsMeCategory"], fallback["category"],
        ]))

        return ButlerWatchNotification(
            watchId: watchId,
            provider: provider,
            threadId: threadId,
            scope: scope,
            title: safeTitle,
            canonicalKind: canonicalKind,
            needsMeCategory: category,
            alertKey: resolvedAlertKey
        )
    }

    private func parseWatchEntry(_ row: [String: Any], nowMs: Int64) -> ButlerWatchEntry? {
        let target = row["target"] as? [String: Any]
        guard let provider = Self.normalizeProvider(Self.firstNonBlank([row["agent"], row["provider"], target?["agent"]])),
              let threadId = Self.firstNonBlank([row["threadId"], row["thread_id"], row["conversationId"], target?["id"]]) else {
            return nil
        }
        let scope = Self.sanitizeScope(Self.firstNonBlank([row["scope"], target?["scope"]]))
        guard NotificationConversationTarget(gateway: "local", provider: provider, conversationId: threadId, scope: scope).isValid() else {
            return nil
        }
        let watchId = Self.firstNonBlank([row["watchId"], row["watch_id"], row["taskId"], row["task_id"], row["id"]])
            ?? "\(provider):\(threadId)"
        let triggers = Self.parseTriggers(row["triggers"] ?? row["watchTriggers"] ?? row["watch_triggers"])
        let watchEnabled: Bool
        if let explicit = Self.boolValue(row["watchEnabled"]) {
            watchEnabled = explicit
        } else if let explicit = Self.boolValue(row["watch_enabled"]) {
            watchEnabled = explicit
        } else if let num = row["watch_enabled"] as? NSNumber {
            watchEnabled = num.intValue != 0
        } else {
            watchEnabled = !triggers.isEmpty
        }

        let explicitExpires = Self.readOptionalInt64(row, keys: ["expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt"])
        let expiresAtMs = explicitExpires ?? (watchEnabled ? nowMs + Self.defaultWatchTTLMs : 0)

        let mutedUntilRaw = Self.readOptionalInt64(row, keys: ["mutedUntilMs", "muted_until_ms"])
        let mutedUntilMs: Int64
        if mutedUntilRaw == Self.permanentMute {
            mutedUntilMs = Self.permanentMute
        } else if let raw = mutedUntilRaw, raw > 0 {
            mutedUntilMs = raw
        } else if Self.boolValue(row["muted"]) == true {
            mutedUntilMs = Self.permanentMute
        } else {
            mutedUntilMs = 0
        }

        let title = Self.sanitizeSafeTitle(Self.firstNonBlank([row["title"], row["threadTitle"], target?["title"]]))
        return ButlerWatchEntry(
            watchId: watchId,
            provider: provider,
            threadId: threadId,
            scope: scope,
            title: title,
            triggers: triggers,
            watchEnabled: watchEnabled,
            expiresAtMs: expiresAtMs,
            mutedUntilMs: mutedUntilMs
        )
    }

    private func mergeWatchFromEvent(
        body: [String: Any],
        payload: [String: Any],
        target: [String: Any]?,
        existing: ButlerWatchEntry?,
        provider: String,
        threadId: String,
        scope: String?,
        nowMs: Int64
    ) -> ButlerWatchEntry? {
        let triggersRaw = body["triggers"] ?? body["watchTriggers"] ?? body["watch_triggers"] ?? payload["triggers"]
        let hasWatchFields = triggersRaw != nil
            || body["watchEnabled"] != nil || body["watch_enabled"] != nil
            || body["expiresAtMs"] != nil || body["watchExpiresAtMs"] != nil || body["watch_expires_at_ms"] != nil
            || body["mutedUntilMs"] != nil || body["muted_until_ms"] != nil || body["muted"] != nil
            || payload["watchEnabled"] != nil || payload["mutedUntilMs"] != nil || payload["muted"] != nil
        if !hasWatchFields && existing == nil { return nil }

        let watchId = Self.firstNonBlank([
            body["watchId"], body["watch_id"], body["taskId"], body["task_id"],
            payload["watchId"], payload["taskId"], existing?.watchId,
        ]) ?? "\(provider):\(threadId)"
        let triggers = triggersRaw != nil ? Self.parseTriggers(triggersRaw) : (existing?.triggers ?? Self.validTriggers)

        let watchEnabled: Bool
        if let explicit = Self.boolValue(body["watchEnabled"]) {
            watchEnabled = explicit
        } else if let explicit = Self.boolValue(body["watch_enabled"]) {
            watchEnabled = explicit
        } else if let num = body["watch_enabled"] as? NSNumber {
            watchEnabled = num.intValue != 0
        } else if let explicit = Self.boolValue(payload["watchEnabled"]) {
            watchEnabled = explicit
        } else if let existing {
            watchEnabled = existing.watchEnabled
        } else {
            watchEnabled = !triggers.isEmpty
        }

        let explicitExpires = Self.readOptionalInt64(body, keys: ["expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt"])
            ?? Self.readOptionalInt64(payload, keys: ["expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt"])
        let expiresAtMs: Int64
        if let explicitExpires {
            expiresAtMs = explicitExpires
        } else if let existing, existing.expiresAtMs > 0 {
            expiresAtMs = existing.expiresAtMs
        } else if watchEnabled {
            expiresAtMs = nowMs + Self.defaultWatchTTLMs
        } else {
            expiresAtMs = 0
        }

        let existingMuted = existing.flatMap { ($0.mutedUntilMs == Self.permanentMute || $0.mutedUntilMs > nowMs) ? $0.mutedUntilMs : nil }
        let explicitMuted = Self.readOptionalInt64(body, keys: ["mutedUntilMs", "muted_until_ms"])
            ?? Self.readOptionalInt64(payload, keys: ["mutedUntilMs", "muted_until_ms"])
        let mutedUntilMs: Int64
        if explicitMuted == Self.permanentMute {
            mutedUntilMs = Self.permanentMute
        } else if let explicitMuted {
            mutedUntilMs = explicitMuted
        } else if let flag = Self.boolValue(body["muted"]) {
            mutedUntilMs = flag ? (existingMuted ?? Self.permanentMute) : 0
        } else if let flag = Self.boolValue(payload["muted"]) {
            mutedUntilMs = flag ? (existingMuted ?? Self.permanentMute) : 0
        } else {
            mutedUntilMs = existing?.mutedUntilMs ?? 0
        }

        let title = Self.sanitizeSafeTitle(Self.firstNonBlank([
            body["title"], body["threadTitle"], target?["title"], payload["title"], existing?.title,
        ]))

        return ButlerWatchEntry(
            watchId: watchId,
            provider: provider,
            threadId: threadId,
            scope: scope,
            title: title,
            triggers: triggers,
            watchEnabled: watchEnabled,
            expiresAtMs: expiresAtMs,
            mutedUntilMs: mutedUntilMs
        )
    }

    private func recordAckedAlert(_ obj: [String: Any]) {
        if let acked = Self.firstNonBlank([
            obj["ackedAlertKey"], obj["acked_alert_key"], obj["ackedReportKey"], obj["acked_report_key"],
        ]) {
            _ = claimAlert(acked)
        }
    }

    private func matchingEntries(provider: String, threadId: String, scope: String?) -> [ButlerWatchEntry] {
        watches.values.filter { entry in
            entry.provider == provider
                && entry.threadId == threadId
                && (scope == nil || entry.scope == nil || entry.scope == scope)
        }
    }

    private func putWatch(key: String, entry: ButlerWatchEntry) {
        if watches[key] == nil { watchOrder.append(key) }
        watches[key] = entry
    }

    private func removeWatch(key: String) {
        watches.removeValue(forKey: key)
        watchOrder.removeAll { $0 == key }
    }

    private func trimWatches(nowMs: Int64) {
        guard watches.count > Self.maxWatchEntries else { return }
        var remaining: [String] = []
        for key in watchOrder {
            guard let entry = watches[key] else { continue }
            let active = entry.watchEnabled && entry.expiresAtMs > nowMs
            let muted = entry.mutedUntilMs == Self.permanentMute || entry.mutedUntilMs > nowMs
            if watches.count > Self.maxWatchEntries && !active && !muted {
                watches.removeValue(forKey: key)
            } else {
                remaining.append(key)
            }
        }
        watchOrder = remaining
        while watchOrder.count > Self.maxWatchEntries {
            let oldest = watchOrder.removeFirst()
            watches.removeValue(forKey: oldest)
        }
    }

    private func entryKey(provider: String, threadId: String, scope: String?) -> String {
        "\(provider)\u{0000}\(threadId)\u{0000}\(scope ?? "")"
    }

    static func normalizeCanonicalKind(_ raw: String) -> String {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "approval", "waiting", "needs", "needs_me", "question":
            return "waiting"
        case "complete", "completed", "result", "done":
            return "completed"
        case "background_finished":
            return "background_finished"
        case "failed", "error":
            return "failed"
        case "disconnected", "offline":
            return "disconnected"
        default:
            return raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        }
    }

    static func normalizeProvider(_ raw: String?) -> String? {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              validProviders.contains(normalized) else {
            return nil
        }
        return normalized
    }

    static func sanitizeSafeTitle(_ raw: String?) -> String {
        guard let raw, !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
            return ""
        }
        var cleaned = String()
        cleaned.reserveCapacity(min(raw.count, 96))
        var lastWasSpace = true
        for scalar in raw.unicodeScalars {
            let isControlOrWhitespace = scalar.value <= 0x20 || scalar.value == 0x7F
                || CharacterSet.whitespacesAndNewlines.contains(scalar)
            if isControlOrWhitespace {
                if !lastWasSpace {
                    cleaned.append(" ")
                    lastWasSpace = true
                }
            } else {
                cleaned.unicodeScalars.append(scalar)
                lastWasSpace = false
            }
            if cleaned.count >= 80 { break }
        }
        return cleaned.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    static func sanitizeScope(_ raw: String?) -> String? {
        guard let raw, !raw.isEmpty, raw.count <= 512 else { return nil }
        return raw
    }

    static func sanitizeNeedsMeCategory(_ raw: String?) -> String? {
        guard let normalized = raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
              validCategories.contains(normalized) else {
            return nil
        }
        return normalized
    }

    static func parseTriggers(_ raw: Any?) -> Set<String> {
        guard let arr = raw as? [Any] else { return [] }
        var out = Set<String>()
        for item in arr {
            guard let text = item as? String else { continue }
            let canonical = normalizeCanonicalKind(text)
            if validTriggers.contains(canonical) { out.insert(canonical) }
        }
        return out
    }

    static func firstNonBlank(_ values: [Any?]) -> String? {
        for raw in values {
            guard let s = raw as? String else { continue }
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && trimmed != "null" {
                return trimmed
            }
        }
        return nil
    }

    static func boolValue(_ raw: Any?) -> Bool? {
        guard let raw else { return nil }
        if let b = raw as? Bool { return b }
        if let num = raw as? NSNumber, CFGetTypeID(num) == CFBooleanGetTypeID() {
            return num.boolValue
        }
        return nil
    }

    static func readOptionalInt64(_ obj: [String: Any], keys: [String]) -> Int64? {
        for key in keys {
            guard let raw = obj[key], !(raw is NSNull) else { continue }
            if let i64 = raw as? Int64 { return i64 }
            if let i = raw as? Int { return Int64(i) }
            if let num = raw as? NSNumber, CFGetTypeID(num) != CFBooleanGetTypeID() {
                let d = num.doubleValue
                if d.isFinite { return Int64(d) }
            }
        }
        return nil
    }
}

/// Lightweight Codex thread/approval tracker ported from `CodexWork.kt`.
private final class CodexNotificationWork {
    private final class ThreadState {
        var main: Bool?
        var name: String = ""
        var active: Bool = false
        var turnId: String?
        var deferredCompletion: BackgroundAlertEvent?
    }

    private static let threadIdRegex = try! NSRegularExpression(pattern: "^[A-Za-z0-9_-]{1,180}$")
    private static let terminalStatuses: Set<String> = ["completed", "failed", "interrupted"]
    private static let sideSources: Set<String> = ["side_chat", "queued_side_chat"]

    private var threads: [String: ThreadState] = [:]
    private var approvals: [String: String] = [:]
    private var terminalTurnsOrder: [String] = []
    private var terminalTurnsSet: Set<String> = []
    private var resolvedApprovalsOrder: [String] = []
    private var resolvedApprovalsSet: Set<String> = []
    private var frameNumbers: [String: Int64] = [:]
    private var epoch: String?
    private var oldEpochs: [String] = []

    var activeCount: Int {
        threads.values.filter { $0.main != false && $0.active }.count
    }

    var approvalCount: Int {
        approvals.values.filter { threads[$0]?.main != false }.count
    }

    func title(for threadId: String) -> String {
        threads[threadId]?.name ?? ""
    }

    func clear() {
        threads.removeAll()
        approvals.removeAll()
        terminalTurnsOrder.removeAll()
        terminalTurnsSet.removeAll()
        resolvedApprovalsOrder.removeAll()
        resolvedApprovalsSet.removeAll()
        frameNumbers.removeAll()
        epoch = nil
        oldEpochs.removeAll()
    }

    func applyFrame(_ message: [String: Any]) -> [BackgroundAlertEvent] {
        if let nextEpoch = message["epoch"] as? String, nextEpoch != epoch {
            if oldEpochs.contains(nextEpoch) { return [] }
            if let currentEpoch = epoch {
                oldEpochs.append(currentEpoch)
                if oldEpochs.count > 8 { oldEpochs.removeFirst() }
            }
            epoch = nextEpoch
            frameNumbers.removeAll()
            resolvedApprovalsOrder.removeAll()
            resolvedApprovalsSet.removeAll()
        }

        let type = (message["type"] as? String) ?? ""
        switch type {
        case "server.request.snapshot":
            guard let rows = message["requests"] as? [[String: Any]] else { return [] }
            return applyApprovalSnapshot(rows)
        case "server.request":
            guard let (requestId, threadId) = parseApproval(message) else { return [] }
            if resolvedApprovalsSet.contains(requestId) { return [] }
            let previous = approvals.updateValue(threadId, forKey: requestId)
            if previous != threadId && threads[threadId]?.main != false {
                return [BackgroundAlertEvent(kind: "approval", identity: requestId, threadId: threadId)]
            }
            return []
        case "server.request.resolved":
            if let requestId = message["requestId"] as? String, !requestId.isEmpty {
                approvals.removeValue(forKey: requestId)
                if resolvedApprovalsSet.insert(requestId).inserted {
                    resolvedApprovalsOrder.append(requestId)
                    if resolvedApprovalsOrder.count > 1024 {
                        let oldest = resolvedApprovalsOrder.removeFirst()
                        resolvedApprovalsSet.remove(oldest)
                    }
                }
            }
            return []
        case "event":
            guard let params = message["params"] as? [String: Any] else { return [] }
            let threadId = (params["threadId"] as? String) ?? ""
            let turn = params["turn"] as? [String: Any]
            let turnId = (turn?["id"] as? String).flatMap { $0.isEmpty || $0 == "null" ? nil : $0 }
            let method = (message["method"] as? String) ?? ""

            if method == "thread/status/changed" || method == "turn/started" || method == "turn/completed" {
                if let seq = ButlerWatchTracker.readOptionalInt64(message, keys: ["sequence"]), seq >= 0 {
                    let stream = method == "thread/status/changed" ? "status/\(threadId)" : "turn/\(threadId)"
                    if seq <= (frameNumbers[stream] ?? -1) { return [] }
                    frameNumbers[stream] = seq
                    if frameNumbers.count > 4000 { frameNumbers.removeAll() }
                }
            }

            switch method {
            case "thread/started":
                if let thread = params["thread"] as? [String: Any] {
                    return applyThread(thread)
                }
                return []
            case "thread/status/changed":
                applyStatus(threadId: threadId, status: params["status"] as? [String: Any])
                return []
            case "thread/deleted", "thread/archived":
                threads.removeValue(forKey: threadId)
                approvals = approvals.filter { $0.value != threadId }
                return []
            case "turn/started":
                if let turnId {
                    observeActiveTurn(threadId: threadId, turnId: turnId)
                }
                return []
            case "turn/completed":
                guard let t = threads[threadId],
                      let status = turn?["status"] as? String,
                      t.active,
                      Self.terminalStatuses.contains(status),
                      let turnId else {
                    return []
                }
                let endKey = "\(threadId)\u{0000}\(turnId)"
                if terminalTurnsSet.contains(endKey) { return [] }
                if let trackedTurn = t.turnId, trackedTurn != turnId { return [] }
                rememberEnd(endKey)
                t.active = false
                t.turnId = nil
                if status == "completed" {
                    let event = BackgroundAlertEvent(kind: "completed", identity: turnId, threadId: threadId)
                    if t.main == false { return [] }
                    return [event]
                }
                return []
            default:
                return []
            }
        default:
            return []
        }
    }

    private func isValidThreadId(_ id: String) -> Bool {
        let range = NSRange(id.startIndex..<id.endIndex, in: id)
        return Self.threadIdRegex.firstMatch(in: id, options: [], range: range) != nil
    }

    private func state(for id: String) -> ThreadState? {
        guard isValidThreadId(id) else { return nil }
        if let existing = threads[id] {
            return existing.main == false ? nil : existing
        }
        let created = ThreadState()
        threads[id] = created
        return created
    }

    private func applyThread(_ thread: [String: Any]) -> [BackgroundAlertEvent] {
        guard let id = thread["id"] as? String, isValidThreadId(id) else { return [] }
        let t = threads[id] ?? {
            let next = ThreadState()
            threads[id] = next
            return next
        }()
        let wasUnknown = t.main == nil
        if !Self.isMainThread(thread) {
            t.main = false
            t.active = false
            t.turnId = nil
            t.deferredCompletion = nil
            approvals = approvals.filter { $0.value != id }
            return []
        }
        if t.main == false { return [] }
        t.main = true
        if let rawName = thread["name"] as? String, rawName != "null" {
            let clean = ButlerWatchTracker.sanitizeSafeTitle(rawName)
            if !clean.isEmpty { t.name = clean }
        }
        applyStatus(threadId: id, status: thread["status"] as? [String: Any])
        guard wasUnknown else { return [] }
        var events = approvals.filter { $0.value == id }.keys.map {
            BackgroundAlertEvent(kind: "approval", identity: $0, threadId: id)
        }
        if let deferred = t.deferredCompletion, !t.active {
            events.append(deferred)
        }
        t.deferredCompletion = nil
        return events
    }

    private func applyStatus(threadId: String, status: [String: Any]?) {
        guard let type = status?["type"] as? String else { return }
        let t = (type == "active") ? state(for: threadId) : threads[threadId]
        guard let t, t.main != false else { return }
        switch type {
        case "active":
            t.active = true
            t.deferredCompletion = nil
        case "idle", "notLoaded", "systemError":
            t.active = false
        default:
            break
        }
    }

    private func observeActiveTurn(threadId: String, turnId: String) {
        guard let t = state(for: threadId) else { return }
        let endKey = "\(threadId)\u{0000}\(turnId)"
        guard !terminalTurnsSet.contains(endKey) else { return }
        t.active = true
        t.turnId = turnId
        t.deferredCompletion = nil
    }

    private func parseApproval(_ message: [String: Any]) -> (String, String)? {
        guard let method = message["method"] as? String, method.hasSuffix("/requestApproval"),
              let requestId = message["requestId"] as? String, !requestId.isEmpty, requestId.count <= 512,
              let params = message["params"] as? [String: Any],
              let threadId = params["threadId"] as? String,
              state(for: threadId) != nil else {
            return nil
        }
        return (requestId, threadId)
    }

    private func applyApprovalSnapshot(_ rows: [[String: Any]]) -> [BackgroundAlertEvent] {
        var next: [String: String] = [:]
        for row in rows {
            guard let (reqId, threadId) = parseApproval(row), !resolvedApprovalsSet.contains(reqId) else { continue }
            next[reqId] = threadId
        }
        var events: [BackgroundAlertEvent] = []
        for (reqId, threadId) in next {
            if approvals[reqId] != threadId && threads[threadId]?.main != false {
                events.append(BackgroundAlertEvent(kind: "approval", identity: reqId, threadId: threadId))
            }
        }
        approvals = next
        return events
    }

    private func rememberEnd(_ key: String) {
        if terminalTurnsSet.insert(key).inserted {
            terminalTurnsOrder.append(key)
            if terminalTurnsOrder.count > 1024 {
                let oldest = terminalTurnsOrder.removeFirst()
                terminalTurnsSet.remove(oldest)
            }
        }
    }

    private static func isMainThread(_ thread: [String: Any]) -> Bool {
        if ButlerWatchTracker.boolValue(thread["ephemeral"]) == true { return false }
        if let ts = thread["threadSource"] as? String {
            if ts.lowercased() == "subagent" || sideSources.contains(ts) { return false }
        }
        if let src = thread["source"] as? String, sideSources.contains(src) { return false }
        if let srcDict = thread["source"] as? [String: Any] {
            if srcDict["subAgent"] != nil { return false }
            for val in srcDict.values {
                if let str = val as? String, sideSources.contains(str) { return false }
            }
        }
        return true
    }
}

/// Lightweight Claude conversation state tracker ported from `ClaudeWork.kt`.
private final class ClaudeNotificationWork {
    private struct State {
        var name: String
        var status: String
        var updatedAt: String
        var revision: String
    }

    private static let uuidRegex = try! NSRegularExpression(
        pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$"
    )
    private static let validStatuses: Set<String> = ["idle", "running", "waiting", "error"]

    private var order: [String] = []
    private var conversations: [String: State] = [:]

    var activeCount: Int {
        conversations.values.filter { $0.status == "running" }.count
    }

    var approvalCount: Int {
        conversations.values.filter { $0.status == "waiting" }.count
    }

    func title(for id: String) -> String {
        conversations[id]?.name ?? ""
    }

    func clear() {
        order.removeAll()
        conversations.removeAll()
    }

    func applyPayload(_ payload: [String: Any]) -> [BackgroundAlertEvent] {
        guard (payload["provider"] as? String) == "claude" else { return [] }
        if let row = payload["conversation"] as? [String: Any] {
            return applyConversation(row)
        }
        if let rows = payload["data"] as? [[String: Any]] {
            return rows.flatMap { applyConversation($0) }
        }
        return []
    }

    private func applyConversation(_ row: [String: Any]) -> [BackgroundAlertEvent] {
        guard let id = row["id"] as? String,
              let status = row["status"] as? String,
              Self.validStatuses.contains(status) else {
            return []
        }
        let range = NSRange(id.startIndex..<id.endIndex, in: id)
        guard Self.uuidRegex.firstMatch(in: id, options: [], range: range) != nil else {
            return []
        }

        let updated = (row["updatedAt"] as? String) ?? ""
        let revision = (row["revision"] as? String) ?? ""
        let previous = conversations[id]
        if let previous, !updated.isEmpty, updated < previous.updatedAt {
            return []
        }

        var events: [BackgroundAlertEvent] = []
        if status == "waiting" && previous?.status != "waiting" {
            events.append(BackgroundAlertEvent(kind: "approval", identity: revision, threadId: id))
        }
        if status == "idle" && (previous?.status == "running" || previous?.status == "waiting") {
            events.append(BackgroundAlertEvent(kind: "complete", identity: revision, threadId: id))
        }

        let safeName = ButlerWatchTracker.sanitizeSafeTitle(row["title"] as? String)
        if conversations[id] == nil { order.append(id) }
        conversations[id] = State(name: safeName, status: status, updatedAt: updated, revision: revision)

        while conversations.count > 200 {
            guard let idx = order.firstIndex(where: { key in
                guard let st = conversations[key]?.status else { return true }
                return st != "running" && st != "waiting"
            }) else {
                break
            }
            let evicted = order.remove(at: idx)
            conversations.removeValue(forKey: evicted)
        }

        return events
    }
}

// MARK: - BackgroundNotificationsManager

/// Singleton coordinating local task/approval notifications, 60s per-slot coalescing,
/// visible-thread suppression, notification tap routing, and iOS BGAppRefresh polling.
final class BackgroundNotificationsManager: NSObject, UNUserNotificationCenterDelegate {
    static let shared = BackgroundNotificationsManager()
    static let refreshTaskIdentifier = "local.deskduo.app.refresh"

    private static let enabledKey = "agentrelay.bg_notifications.enabled"
    private static let persistentKey = "agentrelay.bg_notifications.persistent_connection"

    private let stateQueue = DispatchQueue(label: "local.deskduo.app.bgnotifications")
    private let codexWork = CodexNotificationWork()
    private let claudeWork = ClaudeNotificationWork()
    private let butlerWatch = ButlerWatchTracker()
    private let coalescer = NotificationAlertCoalescer(windowMs: 60_000)

    private var postedEventsOrder: [String] = []
    private var postedEventsSet: Set<String> = []
    private var activeGateway: String?
    private var visibleProvider = "codex"
    private var visibleThreadId: String?
    private var connected = false
    private var linkState = "reconnecting"
    private var permissionState = "prompt"
    private var radarNeedsMeCount = 0
    private var pendingTarget: NotificationConversationTarget?

    private weak var pluginBridge: BackgroundNotificationsPlugin?

    private override init() {
        super.init()
        if UserDefaults.standard.object(forKey: Self.persistentKey) == nil {
            UserDefaults.standard.set(true, forKey: Self.persistentKey)
        }
        refreshAuthorizationStatus(completion: nil)
    }

    var isBackgroundNotificationsEnabled: Bool {
        UserDefaults.standard.bool(forKey: Self.enabledKey)
    }

    var isPersistentConnectionEnabled: Bool {
        if UserDefaults.standard.object(forKey: Self.persistentKey) == nil {
            return true
        }
        return UserDefaults.standard.bool(forKey: Self.persistentKey)
    }

    func attachPlugin(_ plugin: BackgroundNotificationsPlugin) {
        stateQueue.async {
            self.pluginBridge = plugin
            let hasPending = self.pendingTarget != nil
            if hasPending {
                DispatchQueue.main.async {
                    plugin.emitNotificationTargetAvailable()
                }
            }
        }
        refreshAuthorizationStatus(completion: nil)
    }

    func detachPlugin(_ plugin: BackgroundNotificationsPlugin) {
        stateQueue.async {
            if self.pluginBridge === plugin {
                self.pluginBridge = nil
            }
        }
    }

    // MARK: - Shared Contract (Engine & AppDelegate)

    func setVisibleConversation(provider: String, threadId: String?) {
        let normProvider = ButlerWatchTracker.normalizeProvider(provider) ?? "codex"
        let cleanId = threadId?.trimmingCharacters(in: .whitespacesAndNewlines)
        stateQueue.async {
            self.visibleProvider = normProvider
            self.visibleThreadId = (cleanId?.isEmpty == false) ? cleanId : nil
        }
    }

    func updateConnectionState(connected: Bool, linkState: String) {
        stateQueue.async {
            let changed = (self.connected != connected) || (self.linkState != linkState)
            self.connected = connected
            self.linkState = linkState
            if changed {
                self.emitStateChangedLocked()
            }
        }
    }

    func onSessionCleared() {
        stateQueue.async {
            self.activeGateway = nil
            self.visibleThreadId = nil
            self.codexWork.clear()
            self.claudeWork.clear()
            self.butlerWatch.clear()
            self.coalescer.clear()
            self.postedEventsOrder.removeAll()
            self.postedEventsSet.removeAll()
            self.radarNeedsMeCount = 0
            self.pendingTarget = nil
            self.connected = false
            self.linkState = "reconnecting"
            self.emitStateChangedLocked()
        }

        let center = UNUserNotificationCenter.current()
        center.removeAllDeliveredNotifications()
        center.removeAllPendingNotificationRequests()
        BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshTaskIdentifier)
    }

    func handleIncomingSocketFrame(_ json: [String: Any], gateway: String, uiForeground: Bool) {
        stateQueue.async {
            let nowMs = Self.nowEpochMs()
            self.switchGatewayIfNeededLocked(gateway)

            let beforeActive = self.codexWork.activeCount + self.claudeWork.activeCount
            let beforeApprovals = self.codexWork.approvalCount + self.claudeWork.approvalCount
            let notificationsAllowed = self.isBackgroundNotificationsEnabled && self.permissionState == "granted"

            let frameType = (json["type"] as? String) ?? ""
            if frameType == "butler.watch.snapshot" || frameType == "butler.watch.event" || frameType == "butler.watch.muted" {
                self.handleButlerWatchFrameLocked(
                    json,
                    frameType: frameType,
                    gateway: gateway,
                    uiForeground: uiForeground,
                    notificationsAllowed: notificationsAllowed,
                    nowMs: nowMs
                )
            } else if (json["provider"] as? String) == "claude" {
                if frameType == "event",
                   (json["method"] as? String) == "provider/claude/conversation/changed",
                   let params = json["params"] as? [String: Any] {
                    let events = self.claudeWork.applyPayload(params)
                    self.deliverRawEventsLocked(
                        events,
                        provider: "claude",
                        gateway: gateway,
                        uiForeground: uiForeground,
                        notificationsAllowed: notificationsAllowed,
                        nowMs: nowMs
                    )
                }
            } else {
                let isCodexTrackable: Bool
                switch frameType {
                case "server.request", "server.request.resolved", "server.request.snapshot", "sync.ready", "bridge.status":
                    isCodexTrackable = true
                case "event":
                    let method = (json["method"] as? String) ?? ""
                    isCodexTrackable = Self.codexNotificationMethods.contains(method)
                default:
                    isCodexTrackable = false
                }
                if isCodexTrackable {
                    let events = self.codexWork.applyFrame(json)
                    self.deliverRawEventsLocked(
                        events,
                        provider: "codex",
                        gateway: gateway,
                        uiForeground: uiForeground,
                        notificationsAllowed: notificationsAllowed,
                        nowMs: nowMs
                    )
                }
            }

            let afterActive = self.codexWork.activeCount + self.claudeWork.activeCount
            let afterApprovals = self.codexWork.approvalCount + self.claudeWork.approvalCount
            if beforeActive != afterActive || beforeApprovals != afterApprovals {
                self.emitStateChangedLocked()
            }
        }
    }

    func scheduleBackgroundRefreshIfEnabled() {
        guard isBackgroundNotificationsEnabled else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshTaskIdentifier)
            return
        }
        let request = BGAppRefreshTaskRequest(identifier: Self.refreshTaskIdentifier)
        request.earliestBeginDate = Date(timeIntervalSinceNow: 15 * 60)
        do {
            try BGTaskScheduler.shared.submit(request)
        } catch {
            // BGTaskScheduler rejects submissions in iOS Simulator or when Background App Refresh is disabled.
        }
    }

    func performBackgroundRefresh(completion: @escaping (Bool) -> Void) {
        guard isBackgroundNotificationsEnabled else {
            completion(true)
            return
        }

        refreshAuthorizationStatus { [weak self] permission in
            guard let self else {
                completion(false)
                return
            }
            guard permission == "granted" else {
                completion(true)
                return
            }

            GatewayConnectionEngine.shared.fetchButlerRadarSnapshot { [weak self] snapshot in
                guard let self else {
                    completion(false)
                    return
                }
                guard let snapshot else {
                    completion(false)
                    return
                }
                self.processRadarSnapshot(snapshot)
                completion(true)
            }
        }
    }

    // MARK: - Plugin API Helpers

    func setEnabled(_ enabled: Bool, completion: @escaping ([String: Any]) -> Void) {
        UserDefaults.standard.set(enabled, forKey: Self.enabledKey)
        if enabled {
            scheduleBackgroundRefreshIfEnabled()
        } else {
            BGTaskScheduler.shared.cancel(taskRequestWithIdentifier: Self.refreshTaskIdentifier)
        }
        refreshAuthorizationStatus { [weak self] _ in
            guard let self else { return }
            self.stateQueue.async {
                let snapshot = self.stateSnapshotLocked()
                self.emitStateChangedLocked()
                DispatchQueue.main.async { completion(snapshot) }
            }
        }
    }

    func setPersistentConnection(_ enabled: Bool, completion: @escaping ([String: Any]) -> Void) {
        UserDefaults.standard.set(enabled, forKey: Self.persistentKey)
        stateQueue.async {
            let snapshot = self.stateSnapshotLocked()
            self.emitStateChangedLocked()
            DispatchQueue.main.async { completion(snapshot) }
        }
    }

    func getState(completion: @escaping ([String: Any]) -> Void) {
        refreshAuthorizationStatus { [weak self] _ in
            guard let self else { return }
            self.stateQueue.async {
                let snapshot = self.stateSnapshotLocked()
                DispatchQueue.main.async { completion(snapshot) }
            }
        }
    }

    func requestNotificationPermission(completion: @escaping ([String: Any]) -> Void) {
        let center = UNUserNotificationCenter.current()
        center.requestAuthorization(options: [.alert, .sound, .badge]) { [weak self] _, _ in
            guard let self else { return }
            self.refreshAuthorizationStatus { _ in
                if self.isBackgroundNotificationsEnabled {
                    self.scheduleBackgroundRefreshIfEnabled()
                }
                self.stateQueue.async {
                    let snapshot = self.stateSnapshotLocked()
                    self.emitStateChangedLocked()
                    DispatchQueue.main.async { completion(snapshot) }
                }
            }
        }
    }

    func consumePendingTarget() -> NotificationConversationTarget? {
        stateQueue.sync {
            let target = self.pendingTarget
            self.pendingTarget = nil
            return target
        }
    }

    // MARK: - UNUserNotificationCenterDelegate

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        willPresent notification: UNNotification,
        withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void
    ) {
        let userInfo = notification.request.content.userInfo
        let provider = (userInfo["provider"] as? String) ?? ""
        let conversationId = (userInfo["conversationId"] as? String) ?? ""
        let onlyAlertOnce = (userInfo["onlyAlertOnce"] as? Bool) ?? false

        let suppress: Bool = stateQueue.sync {
            !provider.isEmpty
                && !conversationId.isEmpty
                && self.visibleProvider == provider
                && self.visibleThreadId == conversationId
        }

        if suppress {
            completionHandler([])
            return
        }

        if onlyAlertOnce {
            completionHandler([.banner, .list])
        } else {
            completionHandler([.banner, .list, .sound])
        }
    }

    func userNotificationCenter(
        _ center: UNUserNotificationCenter,
        didReceive response: UNNotificationResponse,
        withCompletionHandler completionHandler: @escaping () -> Void
    ) {
        let userInfo = response.notification.request.content.userInfo
        if let gateway = userInfo["gateway"] as? String,
           let provider = userInfo["provider"] as? String,
           let conversationId = userInfo["conversationId"] as? String {
            let scope = ButlerWatchTracker.sanitizeScope(userInfo["scope"] as? String)
            let target = NotificationConversationTarget(
                gateway: gateway,
                provider: provider,
                conversationId: conversationId,
                scope: scope
            )
            if target.isValid() {
                stateQueue.async {
                    self.pendingTarget = target
                    let plugin = self.pluginBridge
                    DispatchQueue.main.async {
                        plugin?.emitNotificationTargetAvailable()
                    }
                }
            }
        }
        completionHandler()
    }

    // MARK: - Internal Delivery & Radar Processing

    private static let codexNotificationMethods: Set<String> = [
        "thread/started",
        "thread/status/changed",
        "thread/archived",
        "thread/deleted",
        "turn/started",
        "turn/completed",
    ]

    private func refreshAuthorizationStatus(completion: ((String) -> Void)?) {
        UNUserNotificationCenter.current().getNotificationSettings { [weak self] settings in
            let next: String
            switch settings.authorizationStatus {
            case .authorized, .provisional, .ephemeral:
                next = "granted"
            case .notDetermined:
                next = "prompt"
            case .denied:
                next = "denied"
            @unknown default:
                next = "denied"
            }
            guard let self else {
                completion?(next)
                return
            }
            self.stateQueue.async {
                let changed = self.permissionState != next
                self.permissionState = next
                if changed {
                    self.emitStateChangedLocked()
                }
                completion?(next)
            }
        }
    }

    private func stateSnapshotLocked() -> [String: Any] {
        let enabled = isBackgroundNotificationsEnabled
        let persistent = isPersistentConnectionEnabled
        let activeTasks = codexWork.activeCount + claudeWork.activeCount
        let pendingApprovals = max(codexWork.approvalCount + claudeWork.approvalCount, radarNeedsMeCount)
        let running = enabled && permissionState == "granted" && (connected || activeGateway != nil)
        return [
            "enabled": enabled,
            "persistentConnection": persistent,
            "permission": permissionState,
            "running": running,
            "connected": connected,
            "linkState": linkState,
            "activeTasks": activeTasks,
            "pendingApprovals": pendingApprovals,
        ]
    }

    private func emitStateChangedLocked() {
        let snapshot = stateSnapshotLocked()
        let plugin = pluginBridge
        DispatchQueue.main.async {
            plugin?.emitStateChanged(snapshot)
        }
    }

    private func switchGatewayIfNeededLocked(_ gateway: String) {
        guard activeGateway != gateway else { return }
        if let previous = activeGateway {
            let previousSlots = butlerWatch.trackedSlots().map {
                Self.taskSlotTag(gateway: previous, provider: $0.provider, threadId: $0.threadId)
            }
            if !previousSlots.isEmpty {
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: previousSlots)
            }
        }
        activeGateway = gateway
        visibleThreadId = nil
        codexWork.clear()
        claudeWork.clear()
        butlerWatch.clear()
        coalescer.clear()
        postedEventsOrder.removeAll()
        postedEventsSet.removeAll()
        radarNeedsMeCount = 0
    }

    private func isVisibleLocked(provider: String, threadId: String, uiForeground: Bool) -> Bool {
        uiForeground && visibleProvider == provider && visibleThreadId == threadId
    }

    private func shouldSuppressRawLocked(provider: String, threadId: String, kind: String, nowMs: Int64) -> Bool {
        butlerWatch.isMuted(provider: provider, threadId: threadId, nowMs: nowMs)
            || butlerWatch.covers(provider: provider, threadId: threadId, canonicalKind: kind, nowMs: nowMs)
    }

    private func claimRawEventLocked(provider: String, event: BackgroundAlertEvent) -> Bool {
        let key = "\(provider):\(event.kind):\(event.threadId):\(event.identity)"
        guard postedEventsSet.insert(key).inserted else { return false }
        postedEventsOrder.append(key)
        if postedEventsOrder.count > 256 {
            let oldest = postedEventsOrder.removeFirst()
            postedEventsSet.remove(oldest)
        }
        return true
    }

    private func deliverRawEventsLocked(
        _ events: [BackgroundAlertEvent],
        provider: String,
        gateway: String,
        uiForeground: Bool,
        notificationsAllowed: Bool,
        nowMs: Int64
    ) {
        for event in events {
            guard claimRawEventLocked(provider: provider, event: event), notificationsAllowed else { continue }
            guard !shouldSuppressRawLocked(provider: provider, threadId: event.threadId, kind: event.kind, nowMs: nowMs) else {
                continue
            }
            guard !isVisibleLocked(provider: provider, threadId: event.threadId, uiForeground: uiForeground) else {
                continue
            }

            let target = NotificationConversationTarget(
                gateway: gateway,
                provider: provider,
                conversationId: event.threadId,
                scope: nil
            )
            guard target.isValid() else { continue }

            let slotTag = Self.taskSlotTag(gateway: gateway, provider: provider, threadId: event.threadId)
            let onlyAlertOnce = coalescer.shouldAlertOnlyOnce(slotTag: slotTag, nowMs: nowMs)
            let rawTitle = (provider == "claude")
                ? claudeWork.title(for: event.threadId)
                : codexWork.title(for: event.threadId)
            let safeThreadTitle = ButlerWatchTracker.sanitizeSafeTitle(rawTitle)

            let isApproval = event.kind == "approval"
            let title = isApproval ? "AgentRelay · 等待审批" : "AgentRelay · 任务完成"
            let appName = Self.appDisplayName(for: provider)
            let body = safeThreadTitle.isEmpty
                ? (isApproval ? "打开 AgentRelay 查看 \(appName) 的待审批操作。" : "打开 AgentRelay 查看 \(appName) 的最新结果。")
                : safeThreadTitle

            postLocalNotification(
                slotTag: slotTag,
                title: title,
                body: body,
                target: target,
                onlyAlertOnce: onlyAlertOnce
            )
        }
    }

    private func handleButlerWatchFrameLocked(
        _ frame: [String: Any],
        frameType: String,
        gateway: String,
        uiForeground: Bool,
        notificationsAllowed: Bool,
        nowMs: Int64
    ) {
        switch frameType {
        case "butler.watch.snapshot":
            let notifications = butlerWatch.applySnapshot(frame, nowMs: nowMs)
            deliverButlerNotificationsLocked(
                notifications,
                gateway: gateway,
                uiForeground: uiForeground,
                notificationsAllowed: notificationsAllowed,
                nowMs: nowMs
            )
        case "butler.watch.event":
            if let notif = butlerWatch.handleWatchEvent(frame, nowMs: nowMs) {
                deliverButlerNotificationsLocked(
                    [notif],
                    gateway: gateway,
                    uiForeground: uiForeground,
                    notificationsAllowed: notificationsAllowed,
                    nowMs: nowMs
                )
            }
        case "butler.watch.muted":
            if let result = butlerWatch.applyMuted(frame, nowMs: nowMs), result.shouldCancelSlot {
                let slotTag = Self.taskSlotTag(gateway: gateway, provider: result.provider, threadId: result.threadId)
                coalescer.resetSlot(slotTag)
                UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [slotTag])
            }
        default:
            break
        }
    }

    private func deliverButlerNotificationsLocked(
        _ notifications: [ButlerWatchNotification],
        gateway: String,
        uiForeground: Bool,
        notificationsAllowed: Bool,
        nowMs: Int64
    ) {
        guard notificationsAllowed else { return }
        for notif in notifications {
            guard !isVisibleLocked(provider: notif.provider, threadId: notif.threadId, uiForeground: uiForeground) else {
                continue
            }
            let target = NotificationConversationTarget(
                gateway: gateway,
                provider: notif.provider,
                conversationId: notif.threadId,
                scope: notif.scope
            )
            guard target.isValid() else { continue }

            let slotTag = Self.taskSlotTag(gateway: gateway, provider: notif.provider, threadId: notif.threadId)
            let onlyAlertOnce = coalescer.shouldAlertOnlyOnce(slotTag: slotTag, nowMs: nowMs)
            let (title, body) = Self.formatButlerNotificationText(notif)
            postLocalNotification(
                slotTag: slotTag,
                title: title,
                body: body,
                target: target,
                onlyAlertOnce: onlyAlertOnce
            )
        }
    }

    private func processRadarSnapshot(_ snapshot: [String: Any]) {
        guard let gateway = GatewayConnectionEngine.shared.currentDisplayedGateway() else { return }
        let groups = (snapshot["groups"] as? [String: Any]) ?? [:]
        let needsMeItems = (groups["needs_me"] as? [[String: Any]]) ?? []

        stateQueue.async {
            let nowMs = Self.nowEpochMs()
            self.switchGatewayIfNeededLocked(gateway)
            self.radarNeedsMeCount = needsMeItems.count
            let notificationsAllowed = self.isBackgroundNotificationsEnabled && self.permissionState == "granted"
            guard notificationsAllowed else {
                self.emitStateChangedLocked()
                return
            }

            for item in needsMeItems {
                if ButlerWatchTracker.boolValue(item["muted"]) == true
                    || ButlerWatchTracker.boolValue(item["acked"]) == true {
                    continue
                }
                let targetObj = item["target"] as? [String: Any]
                guard let provider = ButlerWatchTracker.normalizeProvider(
                    ButlerWatchTracker.firstNonBlank([item["agent"], item["provider"], targetObj?["agent"]])
                ),
                      let threadId = ButlerWatchTracker.firstNonBlank([
                        item["threadId"], item["thread_id"], item["id"], targetObj?["id"],
                      ]) else {
                    continue
                }
                let scope = ButlerWatchTracker.sanitizeScope(
                    ButlerWatchTracker.firstNonBlank([item["scope"], targetObj?["scope"]])
                )
                guard !self.butlerWatch.isMuted(provider: provider, threadId: threadId, nowMs: nowMs, scope: scope) else {
                    continue
                }

                let lifecycle = ButlerWatchTracker.firstNonBlank([item["lifecycleState"], item["lifecycle_state"]]) ?? "waiting"
                let canonicalKind = ButlerWatchTracker.normalizeCanonicalKind(lifecycle)
                let category = ButlerWatchTracker.sanitizeNeedsMeCategory(
                    ButlerWatchTracker.firstNonBlank([item["needsMeCategory"], item["needs_me_category"], item["category"]])
                )
                let updatedTag = ButlerWatchTracker.readOptionalInt64(item, keys: ["updatedAt", "updated_at_ms"])
                    .map(String.init) ?? ""
                let alertKey = ButlerWatchTracker.firstNonBlank([
                    item["alertKey"], item["alert_key"], item["lastReportKey"], item["runId"], item["run_id"],
                ]) ?? "radar:\(provider):\(threadId):\(canonicalKind):\(category ?? ""):\(updatedTag)"

                guard self.butlerWatch.claimAlert(alertKey) else { continue }

                let safeTitle = ButlerWatchTracker.sanitizeSafeTitle(
                    ButlerWatchTracker.firstNonBlank([item["title"], item["threadTitle"], targetObj?["title"]])
                )
                let notif = ButlerWatchNotification(
                    watchId: ButlerWatchTracker.firstNonBlank([item["watchId"], item["taskId"]]) ?? "\(provider):\(threadId)",
                    provider: provider,
                    threadId: threadId,
                    scope: scope,
                    title: safeTitle,
                    canonicalKind: canonicalKind,
                    needsMeCategory: category,
                    alertKey: alertKey
                )
                self.deliverButlerNotificationsLocked(
                    [notif],
                    gateway: gateway,
                    uiForeground: false,
                    notificationsAllowed: true,
                    nowMs: nowMs
                )
            }

            self.emitStateChangedLocked()
        }
    }

    private func postLocalNotification(
        slotTag: String,
        title: String,
        body: String,
        target: NotificationConversationTarget,
        onlyAlertOnce: Bool
    ) {
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.threadIdentifier = slotTag
        if !onlyAlertOnce {
            content.sound = .default
        }
        var userInfo = target.toJSObject()
        userInfo["onlyAlertOnce"] = onlyAlertOnce
        content.userInfo = userInfo

        let request = UNNotificationRequest(identifier: slotTag, content: content, trigger: nil)
        UNUserNotificationCenter.current().add(request, withCompletionHandler: nil)
    }

    // MARK: - Formatting & Slot Hashing

    private static func formatButlerNotificationText(_ notification: ButlerWatchNotification) -> (String, String) {
        let appName = appDisplayName(for: notification.provider)
        let title: String
        switch notification.canonicalKind {
        case "waiting":
            switch notification.needsMeCategory {
            case "approval":
                title = "AgentRelay · 等待审批"
            case "missing_info":
                title = "AgentRelay · 需要补充信息"
            case "decision":
                title = "AgentRelay · 需要你决定"
            default:
                title = "AgentRelay · 需要你处理"
            }
        case "failed":
            title = "AgentRelay · 任务执行失败"
        case "disconnected":
            title = "AgentRelay · 连接中断（未自动重发）"
        case "completed", "background_finished":
            title = "AgentRelay · 任务完成"
        default:
            title = "AgentRelay · 任务进展更新"
        }

        let safeThreadTitle = ButlerWatchTracker.sanitizeSafeTitle(notification.title)
        let body: String
        if !safeThreadTitle.isEmpty {
            body = safeThreadTitle
        } else {
            switch notification.canonicalKind {
            case "waiting":
                body = "打开 AgentRelay 查看 \(appName) 的待处理事项。"
            case "failed":
                body = "打开 AgentRelay 查看 \(appName) 的失败状态。"
            case "disconnected":
                body = "电脑连接已中断，未自动重发，请打开 AgentRelay 核对。"
            default:
                body = "打开 AgentRelay 查看 \(appName) 的最新结果。"
            }
        }
        return (title, body)
    }

    private static func appDisplayName(for provider: String) -> String {
        switch provider {
        case "antigravity": return "Antigravity"
        case "claude": return "Claude Code"
        default: return "Codex"
        }
    }

    private static func taskSlotTag(gateway: String, provider: String, threadId: String) -> String {
        let input = "\(gateway)\u{0000}\(provider)\u{0000}\(threadId)"
        let digest = SHA256.hash(data: Data(input.utf8))
        let hex = digest.map { String(format: "%02x", $0) }.joined()
        return "deskduo-task:\(hex)"
    }

    private static func nowEpochMs() -> Int64 {
        Int64(Date().timeIntervalSince1970 * 1000.0)
    }
}

// MARK: - BackgroundNotificationsPlugin

/// Capacitor 7 plugin bridging notification preferences, permission state, and notification-tap navigation.
@objc(BackgroundNotificationsPlugin)
public final class BackgroundNotificationsPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "BackgroundNotificationsPlugin"
    public let jsName = "BackgroundNotifications"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "consumeNotificationTarget", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "getState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setEnabled", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setPersistentConnection", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "requestNotificationPermission", returnType: CAPPluginReturnPromise),
    ]

    public override func load() {
        super.load()
        BackgroundNotificationsManager.shared.attachPlugin(self)
    }

    internal func emitStateChanged(_ state: [String: Any]) {
        notifyListeners("stateChanged", data: state)
    }

    internal func emitNotificationTargetAvailable() {
        notifyListeners("notificationTarget", data: [:])
    }

    @objc func consumeNotificationTarget(_ call: CAPPluginCall) {
        guard let target = BackgroundNotificationsManager.shared.consumePendingTarget() else {
            call.resolve([:])
            return
        }
        if let activeGateway = GatewayConnectionEngine.shared.currentDisplayedGateway(),
           activeGateway != target.gateway {
            call.resolve([:])
            return
        }
        call.resolve(["target": target.toJSObject()])
    }

    @objc func getState(_ call: CAPPluginCall) {
        BackgroundNotificationsManager.shared.getState { state in
            call.resolve(state)
        }
    }

    @objc func setEnabled(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled") else {
            call.reject("缺少后台开关值。")
            return
        }
        BackgroundNotificationsManager.shared.setEnabled(enabled) { state in
            call.resolve(state)
        }
    }

    @objc func setPersistentConnection(_ call: CAPPluginCall) {
        guard let enabled = call.getBool("enabled") else {
            call.reject("缺少后台连接开关值。")
            return
        }
        BackgroundNotificationsManager.shared.setPersistentConnection(enabled) { state in
            call.resolve(state)
        }
    }

    @objc func requestNotificationPermission(_ call: CAPPluginCall) {
        BackgroundNotificationsManager.shared.requestNotificationPermission { state in
            call.resolve(state)
        }
    }
}
