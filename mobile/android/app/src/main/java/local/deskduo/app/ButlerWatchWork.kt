package local.deskduo.app

import org.json.JSONArray
import org.json.JSONObject

internal data class ButlerWatchEntry(
    val watchId: String,
    val provider: String,
    val threadId: String,
    val scope: String?,
    val title: String,
    val triggers: Set<String>,
    val watchEnabled: Boolean,
    val expiresAtMs: Long,
    val mutedUntilMs: Long,
)

internal data class ButlerWatchNotification(
    val watchId: String,
    val provider: String,
    val threadId: String,
    val scope: String?,
    val title: String,
    val canonicalKind: String,
    val needsMeCategory: String?,
    val alertKey: String,
)

internal data class ButlerWatchMuteResult(
    val provider: String,
    val threadId: String,
    val scope: String?,
    val shouldCancelSlot: Boolean,
    val muted: Boolean,
    val removed: Boolean,
)

internal data class ButlerWatchSlot(
    val provider: String,
    val threadId: String,
    val scope: String? = null,
)

/**
 * Per-gateway Butler V3 watch & mute tracker for Android single-buzz notifications.
 * - Never stores or emits raw prompt, tool input, approval body, or steer text.
 * - Bounded watches map and bounded 256-entry LRU claimedAlerts set for 1x alertKey dedup.
 * - Expired or unwatched threads return false from covers() so raw Codex/Claude alerts fall through.
 */
internal class ButlerWatchWork(
    private val nowProvider: () -> Long = System::currentTimeMillis,
) {
    private val watches = linkedMapOf<String, ButlerWatchEntry>()
    private val claimedAlerts = linkedSetOf<String>()

    fun clear() {
        watches.clear()
        claimedAlerts.clear()
    }

    fun covers(
        provider: String,
        threadId: String,
        canonicalKind: String,
        now: Long = nowProvider(),
        scope: String? = null,
    ): Boolean {
        val normalizedProvider = normalizeProvider(provider) ?: return false
        val normalizedKind = normalizeCanonicalKind(canonicalKind)
        if (normalizedKind !in VALID_TRIGGERS) return false
        return matchingEntries(normalizedProvider, threadId, scope).any { entry ->
            entry.watchEnabled && entry.expiresAtMs > now && normalizedKind in entry.triggers
        }
    }

    fun isMuted(
        provider: String,
        threadId: String,
        now: Long = nowProvider(),
        scope: String? = null,
    ): Boolean {
        val normalizedProvider = normalizeProvider(provider) ?: return false
        return matchingEntries(normalizedProvider, threadId, scope).any { entry ->
            entry.mutedUntilMs == PERMANENT_MUTE || entry.mutedUntilMs > now
        }
    }

    fun hasActiveWatches(now: Long = nowProvider()): Boolean =
        watches.values.any { it.watchEnabled && it.expiresAtMs > now }

    fun activeWatchCount(now: Long = nowProvider()): Int =
        watches.values.count { it.watchEnabled && it.expiresAtMs > now }

    fun trackedSlots(): List<ButlerWatchSlot> =
        watches.values.map { ButlerWatchSlot(it.provider, it.threadId, it.scope) }.distinct()

    fun applySnapshot(payload: JSONObject, now: Long = nowProvider()): List<ButlerWatchNotification> {
        val rows = payload.optJSONArray("watches")
            ?: payload.optJSONArray("tasks")
            ?: payload.optJSONArray("items")
            ?: JSONArray()
        val next = linkedMapOf<String, ButlerWatchEntry>()
        val notifications = mutableListOf<ButlerWatchNotification>()
        for (i in 0 until rows.length()) {
            val row = rows.optJSONObject(i) ?: continue
            val entry = parseWatchEntry(row, now) ?: continue
            next[entryKey(entry.provider, entry.threadId, entry.scope)] = entry
            recordAckedAlert(row)
            if (row.optBoolean("notify", false)) {
                buildNotificationFromPayload(row, entry, now)?.let(notifications::add)
            }
        }
        watches.clear()
        watches.putAll(next)
        trimWatches(now)
        return notifications
    }

    fun handleWatchEvent(payload: JSONObject, now: Long = nowProvider()): ButlerWatchNotification? {
        val body = payload.optJSONObject("event")
            ?: payload.optJSONObject("task")
            ?: payload.optJSONObject("watch")
            ?: payload
        val target = body.optJSONObject("target") ?: payload.optJSONObject("target")

        val provider = normalizeProvider(
            firstNonBlank(
                body.optString("agent"),
                body.optString("provider"),
                target?.optString("agent"),
                payload.optString("agent"),
                payload.optString("provider"),
            ),
        ) ?: return null

        val threadId = firstNonBlank(
            body.optString("threadId"),
            body.optString("thread_id"),
            body.optString("conversationId"),
            target?.optString("id"),
            payload.optString("threadId"),
            payload.optString("thread_id"),
        ) ?: return null

        val scope = sanitizeScope(
            firstNonBlank(
                body.optString("scope"),
                target?.optString("scope"),
                payload.optString("scope"),
            ),
        )
        if (!NotificationConversation("local", provider, threadId, scope).isValid()) return null

        val key = entryKey(provider, threadId, scope)
        val existing = watches[key]
        val removed = body.optBoolean("removed", false) || payload.optBoolean("removed", false)
        if (removed) {
            watches.remove(key)
            return null
        }

        val updatedEntry = mergeWatchFromEvent(body, payload, target, existing, provider, threadId, scope, now)
        if (updatedEntry != null) {
            watches[key] = updatedEntry
            trimWatches(now)
        }
        recordAckedAlert(body)
        if (body !== payload) recordAckedAlert(payload)

        val rawReportKind = firstNonBlank(
            body.optString("reportKind"),
            body.optString("report_kind"),
            body.optString("kind"),
            body.optString("eventKind"),
            payload.optString("reportKind"),
            payload.optString("report_kind"),
            payload.optString("kind"),
        )?.lowercase().orEmpty()

        // Desktop direct-steer previews are strictly UI-only and NEVER buzz Android.
        if (rawReportKind == "steer") return null

        val rawCanonical = firstNonBlank(
            body.optString("canonicalKind"),
            body.optString("canonical_kind"),
            body.optString("trigger"),
            payload.optString("canonicalKind"),
            payload.optString("trigger"),
            rawReportKind,
            body.optString("lifecycleState"),
            body.optString("lifecycle_state"),
        )?.lowercase().orEmpty()
        if (rawCanonical == "steer") return null

        val shouldNotify = if (body.has("notify")) body.optBoolean("notify", false) else payload.optBoolean("notify", false)
        if (!shouldNotify) return null

        val effectiveEntry = updatedEntry ?: existing
        return buildNotificationFromPayload(
            payload = body,
            fallbackPayload = payload,
            entry = effectiveEntry,
            provider = provider,
            threadId = threadId,
            scope = scope,
            rawReportKind = rawCanonical,
            now = now,
        )
    }

    fun applyMuted(payload: JSONObject, now: Long = nowProvider()): ButlerWatchMuteResult? {
        val body = payload.optJSONObject("watch") ?: payload.optJSONObject("task") ?: payload
        val target = body.optJSONObject("target") ?: payload.optJSONObject("target")
        val watchId = firstNonBlank(
            body.optString("watchId"),
            body.optString("watch_id"),
            body.optString("taskId"),
            body.optString("task_id"),
            payload.optString("watchId"),
            payload.optString("taskId"),
        )

        var provider = normalizeProvider(
            firstNonBlank(
                body.optString("agent"),
                body.optString("provider"),
                target?.optString("agent"),
                payload.optString("agent"),
                payload.optString("provider"),
            ),
        )
        var threadId = firstNonBlank(
            body.optString("threadId"),
            body.optString("thread_id"),
            body.optString("conversationId"),
            target?.optString("id"),
            payload.optString("threadId"),
            payload.optString("thread_id"),
        )
        var scope = sanitizeScope(
            firstNonBlank(
                body.optString("scope"),
                target?.optString("scope"),
                payload.optString("scope"),
            ),
        )

        val matchedById = if (watchId != null) {
            watches.entries.firstOrNull { it.value.watchId == watchId }?.value
        } else {
            null
        }
        if (provider == null && matchedById != null) provider = matchedById.provider
        if (threadId == null && matchedById != null) threadId = matchedById.threadId
        if (scope == null && matchedById != null) scope = matchedById.scope

        if (provider == null || threadId == null) return null
        if (!NotificationConversation("local", provider, threadId, scope).isValid()) return null

        val key = entryKey(provider, threadId, scope)
        val removed = body.optBoolean("removed", false) ||
            payload.optBoolean("removed", false) ||
            body.optBoolean("unwatched", false) ||
            payload.optBoolean("unwatched", false)
        if (removed) {
            watches.remove(key)
            if (watchId != null) {
                watches.entries.removeAll { it.value.watchId == watchId }
            }
            return ButlerWatchMuteResult(
                provider = provider,
                threadId = threadId,
                scope = scope,
                shouldCancelSlot = true,
                muted = false,
                removed = true,
            )
        }

        val mutedUntilRaw = readOptionalLong(body, "mutedUntilMs", "muted_until_ms")
            ?: readOptionalLong(payload, "mutedUntilMs", "muted_until_ms")
        val ttlMs = readOptionalLong(body, "ttlMs", "ttl_ms")
            ?: readOptionalLong(payload, "ttlMs", "ttl_ms")
        val hasMutedFlag = body.has("muted") || payload.has("muted")
        val mutedFlag = if (body.has("muted")) {
            body.optBoolean("muted", false)
        } else if (payload.has("muted")) {
            payload.optBoolean("muted", false)
        } else {
            mutedUntilRaw != null && (mutedUntilRaw == PERMANENT_MUTE || mutedUntilRaw > now)
        }

        val resolvedMutedUntil = if (!mutedFlag && hasMutedFlag) {
            0L
        } else if (mutedFlag) {
            when {
                mutedUntilRaw == PERMANENT_MUTE -> PERMANENT_MUTE
                mutedUntilRaw != null && mutedUntilRaw > now -> mutedUntilRaw
                ttlMs != null && ttlMs > 0L -> now + ttlMs
                else -> PERMANENT_MUTE
            }
        } else {
            0L
        }

        val existing = watches[key] ?: matchedById
        if (resolvedMutedUntil == PERMANENT_MUTE || resolvedMutedUntil > now) {
            val updated = if (existing != null) {
                existing.copy(mutedUntilMs = resolvedMutedUntil)
            } else {
                ButlerWatchEntry(
                    watchId = watchId ?: "mute:$provider:$threadId",
                    provider = provider,
                    threadId = threadId,
                    scope = scope,
                    title = sanitizeSafeTitle(firstNonBlank(body.optString("title"), target?.optString("title"))),
                    triggers = emptySet(),
                    watchEnabled = false,
                    expiresAtMs = 0L,
                    mutedUntilMs = resolvedMutedUntil,
                )
            }
            watches[key] = updated
            trimWatches(now)
            return ButlerWatchMuteResult(
                provider = provider,
                threadId = threadId,
                scope = scope,
                shouldCancelSlot = true,
                muted = true,
                removed = false,
            )
        } else {
            if (existing != null) {
                if (existing.watchEnabled) {
                    watches[key] = existing.copy(mutedUntilMs = 0L)
                } else {
                    watches.remove(key)
                }
            }
            return ButlerWatchMuteResult(
                provider = provider,
                threadId = threadId,
                scope = scope,
                shouldCancelSlot = false,
                muted = false,
                removed = false,
            )
        }
    }

    private fun buildNotificationFromPayload(
        row: JSONObject,
        entry: ButlerWatchEntry,
        now: Long,
    ): ButlerWatchNotification? {
        val rawReportKind = firstNonBlank(
            row.optString("reportKind"),
            row.optString("report_kind"),
            row.optString("kind"),
            row.optString("lifecycleState"),
            row.optString("lifecycle_state"),
        )?.lowercase().orEmpty()
        if (rawReportKind == "steer") return null
        return buildNotificationFromPayload(
            payload = row,
            fallbackPayload = row,
            entry = entry,
            provider = entry.provider,
            threadId = entry.threadId,
            scope = entry.scope,
            rawReportKind = rawReportKind,
            now = now,
        )
    }

    private fun buildNotificationFromPayload(
        payload: JSONObject,
        fallbackPayload: JSONObject,
        entry: ButlerWatchEntry?,
        provider: String,
        threadId: String,
        scope: String?,
        rawReportKind: String,
        now: Long,
    ): ButlerWatchNotification? {
        if (isMuted(provider, threadId, now, scope)) return null
        val inlineMuted = payload.optBoolean("muted", false) || fallbackPayload.optBoolean("muted", false)
        val inlineMutedUntil = readOptionalLong(payload, "mutedUntilMs", "muted_until_ms")
            ?: readOptionalLong(fallbackPayload, "mutedUntilMs", "muted_until_ms")
            ?: 0L
        if (inlineMuted || inlineMutedUntil == PERMANENT_MUTE || inlineMutedUntil > now) return null

        val canonicalKind = normalizeCanonicalKind(
            rawReportKind.ifBlank {
                firstNonBlank(
                    payload.optString("lifecycleState"),
                    payload.optString("lifecycle_state"),
                    fallbackPayload.optString("lifecycleState"),
                ).orEmpty()
            },
        )
        if (canonicalKind !in VALID_TRIGGERS) return null

        val watchId = firstNonBlank(
            payload.optString("watchId"),
            payload.optString("watch_id"),
            payload.optString("taskId"),
            payload.optString("task_id"),
            fallbackPayload.optString("watchId"),
            fallbackPayload.optString("taskId"),
            entry?.watchId,
        ) ?: "$provider:$threadId"

        val revisionOrRunId = firstNonBlank(
            payload.optString("runId"),
            payload.optString("run_id"),
            payload.optString("revision"),
            payload.optString("opId"),
            fallbackPayload.optString("runId"),
            fallbackPayload.optString("revision"),
        )
        val alertKey = firstNonBlank(
            payload.optString("alertKey"),
            payload.optString("alert_key"),
            payload.optString("reportKey"),
            payload.optString("report_key"),
            payload.optString("lastReportKey"),
            payload.optString("last_report_key"),
            fallbackPayload.optString("alertKey"),
            fallbackPayload.optString("reportKey"),
        ) ?: revisionOrRunId?.let { "$watchId:$canonicalKind:$it" } ?: return null

        if (!claimAlert(alertKey)) return null

        val target = payload.optJSONObject("target") ?: fallbackPayload.optJSONObject("target")
        val safeTitle = sanitizeSafeTitle(
            firstNonBlank(
                payload.optString("title"),
                payload.optString("threadTitle"),
                target?.optString("title"),
                fallbackPayload.optString("title"),
                entry?.title,
            ),
        )
        val category = sanitizeNeedsMeCategory(
            firstNonBlank(
                payload.optString("needsMeCategory"),
                payload.optString("needs_me_category"),
                payload.optString("category"),
                fallbackPayload.optString("needsMeCategory"),
                fallbackPayload.optString("category"),
            ),
        )

        return ButlerWatchNotification(
            watchId = watchId,
            provider = provider,
            threadId = threadId,
            scope = scope,
            title = safeTitle,
            canonicalKind = canonicalKind,
            needsMeCategory = category,
            alertKey = alertKey,
        )
    }

    private fun parseWatchEntry(row: JSONObject, now: Long): ButlerWatchEntry? {
        val target = row.optJSONObject("target")
        val provider = normalizeProvider(
            firstNonBlank(row.optString("agent"), row.optString("provider"), target?.optString("agent")),
        ) ?: return null
        val threadId = firstNonBlank(
            row.optString("threadId"),
            row.optString("thread_id"),
            row.optString("conversationId"),
            target?.optString("id"),
        ) ?: return null
        val scope = sanitizeScope(firstNonBlank(row.optString("scope"), target?.optString("scope")))
        if (!NotificationConversation("local", provider, threadId, scope).isValid()) return null

        val watchId = firstNonBlank(
            row.optString("watchId"),
            row.optString("watch_id"),
            row.optString("taskId"),
            row.optString("task_id"),
            row.optString("id"),
        ) ?: "$provider:$threadId"
        val triggers = parseTriggers(row.optJSONArray("triggers") ?: row.optJSONArray("watchTriggers") ?: row.optJSONArray("watch_triggers"))
        val watchEnabled = when {
            row.has("watchEnabled") -> row.optBoolean("watchEnabled", false)
            row.has("watch_enabled") -> row.optInt("watch_enabled", 0) != 0 || row.optBoolean("watch_enabled", false)
            else -> triggers.isNotEmpty()
        }
        val explicitExpires = readOptionalLong(row, "expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt")
        val expiresAtMs = when {
            explicitExpires != null -> explicitExpires
            watchEnabled -> now + DEFAULT_WATCH_TTL_MS
            else -> 0L
        }
        val mutedUntilRaw = readOptionalLong(row, "mutedUntilMs", "muted_until_ms")
        val mutedUntilMs = when {
            mutedUntilRaw == PERMANENT_MUTE -> PERMANENT_MUTE
            mutedUntilRaw != null && mutedUntilRaw > 0L -> mutedUntilRaw
            row.optBoolean("muted", false) -> PERMANENT_MUTE
            else -> 0L
        }
        val title = sanitizeSafeTitle(
            firstNonBlank(row.optString("title"), row.optString("threadTitle"), target?.optString("title")),
        )
        return ButlerWatchEntry(
            watchId = watchId,
            provider = provider,
            threadId = threadId,
            scope = scope,
            title = title,
            triggers = triggers,
            watchEnabled = watchEnabled,
            expiresAtMs = expiresAtMs,
            mutedUntilMs = mutedUntilMs,
        )
    }

    private fun mergeWatchFromEvent(
        body: JSONObject,
        payload: JSONObject,
        target: JSONObject?,
        existing: ButlerWatchEntry?,
        provider: String,
        threadId: String,
        scope: String?,
        now: Long,
    ): ButlerWatchEntry? {
        val triggersArr = body.optJSONArray("triggers")
            ?: body.optJSONArray("watchTriggers")
            ?: body.optJSONArray("watch_triggers")
            ?: payload.optJSONArray("triggers")
        val hasWatchFields = triggersArr != null ||
            body.has("watchEnabled") || body.has("watch_enabled") ||
            body.has("expiresAtMs") || body.has("watchExpiresAtMs") || body.has("watch_expires_at_ms") ||
            body.has("mutedUntilMs") || body.has("muted_until_ms") || body.has("muted") ||
            payload.has("watchEnabled") || payload.has("mutedUntilMs") || payload.has("muted")

        if (!hasWatchFields && existing == null) return null

        val watchId = firstNonBlank(
            body.optString("watchId"),
            body.optString("watch_id"),
            body.optString("taskId"),
            body.optString("task_id"),
            payload.optString("watchId"),
            payload.optString("taskId"),
            existing?.watchId,
        ) ?: "$provider:$threadId"
        val triggers = if (triggersArr != null) parseTriggers(triggersArr) else existing?.triggers ?: DEFAULT_TRIGGERS
        val watchEnabled = when {
            body.has("watchEnabled") -> body.optBoolean("watchEnabled", false)
            body.has("watch_enabled") -> body.optInt("watch_enabled", 0) != 0 || body.optBoolean("watch_enabled", false)
            payload.has("watchEnabled") -> payload.optBoolean("watchEnabled", false)
            existing != null -> existing.watchEnabled
            else -> triggers.isNotEmpty()
        }
        val explicitExpires = readOptionalLong(body, "expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt")
            ?: readOptionalLong(payload, "expiresAtMs", "watchExpiresAtMs", "watch_expires_at_ms", "expiresAt")
        val expiresAtMs = when {
            explicitExpires != null -> explicitExpires
            existing != null && existing.expiresAtMs > 0L -> existing.expiresAtMs
            watchEnabled -> now + DEFAULT_WATCH_TTL_MS
            else -> 0L
        }
        val existingMuted = existing?.mutedUntilMs?.takeIf { it == PERMANENT_MUTE || it > now }
        val explicitMutedUntil = readOptionalLong(body, "mutedUntilMs", "muted_until_ms")
            ?: readOptionalLong(payload, "mutedUntilMs", "muted_until_ms")
        val mutedUntilMs = when {
            explicitMutedUntil == PERMANENT_MUTE -> PERMANENT_MUTE
            explicitMutedUntil != null -> explicitMutedUntil
            body.has("muted") -> if (body.optBoolean("muted", false)) existingMuted ?: PERMANENT_MUTE else 0L
            payload.has("muted") -> if (payload.optBoolean("muted", false)) existingMuted ?: PERMANENT_MUTE else 0L
            else -> existing?.mutedUntilMs ?: 0L
        }
        val title = sanitizeSafeTitle(
            firstNonBlank(
                body.optString("title"),
                body.optString("threadTitle"),
                target?.optString("title"),
                payload.optString("title"),
                existing?.title,
            ),
        )
        return ButlerWatchEntry(
            watchId = watchId,
            provider = provider,
            threadId = threadId,
            scope = scope,
            title = title,
            triggers = triggers,
            watchEnabled = watchEnabled,
            expiresAtMs = expiresAtMs,
            mutedUntilMs = mutedUntilMs,
        )
    }

    private fun recordAckedAlert(obj: JSONObject) {
        val acked = firstNonBlank(
            obj.optString("ackedAlertKey"),
            obj.optString("acked_alert_key"),
            obj.optString("ackedReportKey"),
            obj.optString("acked_report_key"),
        )
        if (acked != null) claimAlert(acked)
    }

    private fun claimAlert(alertKey: String): Boolean {
        val trimmed = alertKey.trim()
        if (trimmed.isEmpty() || trimmed.length > MAX_ALERT_KEY_LENGTH) return false
        if (trimmed in claimedAlerts) return false
        claimedAlerts.add(trimmed)
        while (claimedAlerts.size > MAX_CLAIMED_ALERTS) {
            claimedAlerts.remove(claimedAlerts.first())
        }
        return true
    }

    private fun matchingEntries(provider: String, threadId: String, scope: String?): List<ButlerWatchEntry> =
        watches.values.filter { entry ->
            entry.provider == provider &&
                entry.threadId == threadId &&
                (scope == null || entry.scope == null || entry.scope == scope)
        }

    private fun trimWatches(now: Long) {
        if (watches.size <= MAX_WATCH_ENTRIES) return
        val iterator = watches.entries.iterator()
        while (iterator.hasNext() && watches.size > MAX_WATCH_ENTRIES) {
            val entry = iterator.next().value
            val active = entry.watchEnabled && entry.expiresAtMs > now
            val muted = entry.mutedUntilMs == PERMANENT_MUTE || entry.mutedUntilMs > now
            if (!active && !muted) iterator.remove()
        }
        while (watches.size > MAX_WATCH_ENTRIES) {
            watches.remove(watches.keys.first())
        }
    }

    private fun entryKey(provider: String, threadId: String, scope: String?): String =
        "$provider\u0000$threadId\u0000${scope.orEmpty()}"

    companion object {
        const val PERMANENT_MUTE = -1L
        const val MAX_CLAIMED_ALERTS = 256
        private const val MAX_WATCH_ENTRIES = 128
        private const val MAX_ALERT_KEY_LENGTH = 256
        private const val DEFAULT_WATCH_TTL_MS = 24L * 60L * 60L * 1000L

        private val VALID_PROVIDERS = setOf("codex", "claude", "antigravity")
        internal val VALID_TRIGGERS = setOf(
            "completed",
            "background_finished",
            "waiting",
            "failed",
            "disconnected",
        )
        private val DEFAULT_TRIGGERS = VALID_TRIGGERS
        private val VALID_CATEGORIES = setOf("approval", "missing_info", "decision", "failed", "disconnected")

        internal fun normalizeCanonicalKind(raw: String): String = when (raw.trim().lowercase()) {
            "approval", "waiting", "needs", "needs_me", "question" -> "waiting"
            "complete", "completed", "result", "done" -> "completed"
            "background_finished" -> "background_finished"
            "failed", "error" -> "failed"
            "disconnected", "offline" -> "disconnected"
            else -> raw.trim().lowercase()
        }

        internal fun normalizeProvider(raw: String?): String? {
            val normalized = raw?.trim()?.lowercase().orEmpty()
            return normalized.takeIf { it in VALID_PROVIDERS }
        }

        internal fun sanitizeSafeTitle(raw: String?): String {
            if (raw.isNullOrBlank()) return ""
            return raw
                .replace(Regex("[\\r\\n\\t\\u0000-\\u001F\\u007F]+"), " ")
                .replace(Regex("\\s+"), " ")
                .trim()
                .take(80)
        }

        private fun sanitizeScope(raw: String?): String? =
            raw?.takeIf { it.isNotEmpty() && it.length <= 512 }

        private fun sanitizeNeedsMeCategory(raw: String?): String? {
            val normalized = raw?.trim()?.lowercase().orEmpty()
            return normalized.takeIf { it in VALID_CATEGORIES }
        }

        private fun parseTriggers(raw: JSONArray?): Set<String> {
            if (raw == null) return emptySet()
            val out = linkedSetOf<String>()
            for (i in 0 until raw.length()) {
                val value = raw.optString(i).trim().lowercase()
                val canonical = normalizeCanonicalKind(value)
                if (canonical in VALID_TRIGGERS) out.add(canonical)
            }
            return out
        }

        private fun firstNonBlank(vararg values: String?): String? =
            values.firstOrNull { !it.isNullOrBlank() && it != "null" }?.trim()

        private fun readOptionalLong(obj: JSONObject, vararg keys: String): Long? {
            for (key in keys) {
                if (!obj.has(key) || obj.isNull(key)) continue
                val value = obj.opt(key)
                when (value) {
                    is Long -> return value
                    is Int -> return value.toLong()
                    is Number -> {
                        val d = value.toDouble()
                        if (d.isFinite()) return d.toLong()
                    }
                }
            }
            return null
        }
    }
}
