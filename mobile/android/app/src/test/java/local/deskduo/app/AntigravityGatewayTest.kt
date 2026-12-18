package local.deskduo.app

import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class AntigravityGatewayTest {
    private val id = "20000000-0000-4000-8000-000000000001"
    private val op = "30000000-0000-4000-8000-000000000001"
    private val session = GatewaySession("Test", "https://test.ts.net:4546/", "sample-cookie", 0, fingerprint = "a".repeat(64))

    private fun options() = JSONObject().put("gateway", session.origin)
        .put("conversationId", id).put("opId", op).put("mode", "steer")
        .put("revision", "opaque-reference").put("text", "只回答橙子")

    @Test fun interactiveRoutesUseOnlyThePairedConversationAndValidatedFields() {
        val read = AntigravityRequest(AntigravityAction.CONTROL, options())
        assertEquals("GET", read.request(session).method)
        assertEquals("/api/providers/antigravity/conversations/$id/control", read.request(session).url.encodedPath)
        assertEquals("sample-cookie", read.request(session).header("Cookie"))
        val snapshot = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("revision", "opaque-reference").put("canStop", true).put("models", JSONArray()).put("requests", JSONArray())
        assertTrue(read.validates(snapshot))
        assertFalse(read.validates(snapshot.put("conversationId", op)))

        val input = options().put("action", "send_model").put("model", "claude-example-medium")
            .put("stateToken", "not-a-client-field").put("url", "https://elsewhere.invalid")
        val send = AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input)
        val request = send.request(session)
        assertEquals("POST", request.method)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "revision", "action", "model", "text"), body.keys().asSequence().toSet())
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("action", "send_model").put("status", "applied")
        assertTrue(send.validates(receipt))
        assertFalse(send.validates(receipt.put("action", "stop")))
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input.put("action", "other"))
        }
        val check = AntigravityRequest(AntigravityAction.CONTROL_OPERATION, options().put("action", "send_model"))
        assertEquals("GET", check.request(session).method)
        assertEquals("/api/providers/antigravity/conversations/$id/control/operations/$op", check.request(session).url.encodedPath)
        assertTrue(check.validates(receipt.put("action", "send_model").put("status", "accepted")))
        assertFalse(check.validates(receipt.put("opId", id)))
        val bound = AntigravityRequest(AntigravityAction.CONTROL_SUBMIT, input.put("action", "stop").put("stateVersion", op))
        val boundBody = JSONObject(Buffer().also { bound.request(session).body!!.writeTo(it) }.readUtf8())
        assertEquals(op, boundBody.getString("stateVersion"))
        assertFalse(boundBody.has("stateToken"))
    }

    @Test fun pathsAndQueriesAreConstrainedToThePairedProvider() {
        val options = options().put("before", "../?x=1").put("limit", 40).put("url", "https://elsewhere.invalid")
        val request = AntigravityRequest(AntigravityAction.HISTORY, options).request(session)
        assertEquals("test.ts.net", request.url.host)
        assertEquals("/api/providers/antigravity/conversations/$id/messages", request.url.encodedPath)
        assertEquals("../?x=1", request.url.queryParameter("before"))
        assertEquals("40", request.url.queryParameter("limit"))
        assertEquals("sample-cookie", request.header("Cookie"))
    }

    @Test fun messageIsPostedWithExactFieldsAndChecksItsReceipt() {
        val action = AntigravityRequest(AntigravityAction.SEND, options().put("path", "forged-path"))
        val request = action.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/send", request.url.encodedPath)
        val buffer = Buffer().also { request.body!!.writeTo(it) }
        val body = JSONObject(buffer.readUtf8())
        assertEquals(setOf("opId", "mode", "revision", "text"), body.keys().asSequence().toSet())
        assertEquals("只回答橙子", body.getString("text"))
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "steer").put("status", "pending")
        assertTrue(action.validates(receipt))
        assertFalse(action.validates(receipt.put("provider", "codex")))
        assertFalse(action.validates(receipt.put("provider", "antigravity").put("conversationId", op)))
    }

    @Test fun nativeSendUsesTheVerifiedOriginalConversationAndMode() {
        val action = AntigravityRequest(AntigravityAction.SEND, options().put("mode", "native").put("revision", id))
        val request = action.request(session)
        val buffer = Buffer().also { request.body!!.writeTo(it) }
        val body = JSONObject(buffer.readUtf8())
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/send", request.url.encodedPath)
        assertEquals("native", body.getString("mode"))
        assertEquals(id, body.getString("revision"))
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "native").put("status", "accepted")
        val query = AntigravityRequest(AntigravityAction.OPERATION, options())
        assertEquals("/api/providers/antigravity/operations/$op", query.request(session).url.encodedPath)
        assertTrue(action.validates(receipt))
        assertTrue(query.validates(receipt))
        assertFalse(action.validates(receipt.put("mode", "idle")))
        assertFalse(query.validates(receipt.put("mode", "attach")))
        assertFalse(query.validates(receipt.put("mode", "native").put("opId", id)))
    }

    @Test fun nativeSendRejectsForeignRevisionAndCannotInvokeOtherEndpoints() {
        val wrong = assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.SEND, options().put("mode", "native").put("revision", op))
        }
        assertEquals("INVALID_REQUEST", wrong.code)
        for (mode in listOf("stop_next", "attach")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", mode).put("revision", id))
            }
        }
    }

    @Test fun queueAndNextInvocationStopUseDifferentNarrowRequestsAndReceipts() {
        val queue = AntigravityRequest(AntigravityAction.SEND, options().put("mode", "queue"))
        val queued = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("opId", op).put("mode", "queue").put("status", "pending")
        assertTrue(queue.validates(queued))
        assertEquals("queue_full", queue.httpError(409, JSONObject().put("error", JSONObject().put("code", "queue_full"))).code)

        val revision = "40000000-0000-4000-8000-000000000001"
        val stop = AntigravityRequest(AntigravityAction.STOP_NEXT, options().put("revision", revision).put("how", "immediate"))
        val request = stop.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/stop", request.url.encodedPath)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals(setOf("opId", "revision", "how"), body.keys().asSequence().toSet())
        assertEquals("next_invocation", body.getString("how"))
        assertEquals(revision, body.getString("revision"))
        assertFalse(stop.validates(queued))
        assertTrue(stop.validates(queued.put("mode", "stop_next")))
        assertFalse(stop.validates(queued.put("conversationId", op)))
    }

    @Test fun usageReadsOnlyTheCurrentConversationAndAcceptsMissingSamples() {
        val usage = AntigravityRequest(AntigravityAction.USAGE, options())
        val request = usage.request(session)
        assertEquals("GET", request.method)
        assertEquals("/api/providers/antigravity/conversations/$id/usage", request.url.encodedPath)
        val receipt = JSONObject().put("provider", "antigravity").put("conversationId", id)
            .put("model", "claude-sonnet-5-5-medium").put("observedAt", JSONObject.NULL)
            .put("lastInvocation", JSONObject().put("inputTokens", 155).put("cacheReadTokens", 0).put("outputTokens", JSONObject.NULL))
        assertTrue(usage.validates(receipt))
        assertFalse(usage.validates(receipt.put("conversationId", op)))
        assertTrue(usage.validates(receipt.put("conversationId", id).put("model", JSONObject.NULL).put("lastInvocation", JSONObject.NULL)))
    }

    @Test fun accountQuotaReadsWithoutAConversationAndValidatesTheWindowData() {
        val action = AntigravityRequest(AntigravityAction.QUOTA, JSONObject().put("gateway", session.origin))
        val request = action.request(session)
        assertEquals("GET", request.method)
        assertEquals("/api/providers/antigravity/quota", request.url.encodedPath)
        assertEquals(null, request.url.query)
        assertEquals(session.cookie, request.header("Cookie"))
        assertFalse(action.writes)

        val reply = JSONObject().put("provider", "antigravity")
        assertFalse(action.validates(reply))
        assertTrue(action.validates(reply.put("quota", JSONObject.NULL)))
        val bar = JSONObject().put("label", "Gemini").put("minutes", 300)
            .put("usedPercent", 41.5).put("resetsAt", 1796245200000L)
        val quota = JSONObject().put("observedAt", "2026-12-02T18:20:00.000Z").put("bars", JSONArray().put(bar))
        assertTrue(action.validates(reply.put("quota", quota)))
        assertFalse(action.validates(reply.put("provider", "codex")))
        reply.put("provider", "antigravity")
        quota.put("observedAt", "unavailable")
        assertFalse(action.validates(reply))
        quota.put("observedAt", "2026-12-02T18:20:00.000Z")
        bar.put("minutes", 600)
        assertFalse(action.validates(reply))
        bar.put("minutes", 300).put("usedPercent", 101)
        assertFalse(action.validates(reply))
        assertEquals("GATEWAY_UNSUPPORTED", action.httpError(404, null).code)
    }

    @Test fun createUsesOnlyTheVerifiedProjectAndBindsReceiptsToThatProject() {
        val created = "50000000-0000-4000-8000-000000000001"
        val model = "claude-sonnet-5-5-medium"
        val text = "只回复：收到\n这是第二行"
        val project = options().put("projectId", id)
        val projects = AntigravityRequest(AntigravityAction.PROJECTS, project)
        assertEquals("GET", projects.request(session).method)
        assertEquals("/api/providers/antigravity/projects", projects.request(session).url.encodedPath)
        val create = AntigravityRequest(AntigravityAction.CREATE, project.put("text", text).put("model", model))
        val request = create.request(session)
        val body = JSONObject(Buffer().also { request.body!!.writeTo(it) }.readUtf8())
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/projects/$id/conversations", request.url.encodedPath)
        assertEquals(session.cookie, request.header("Cookie"))
        assertEquals(setOf("opId", "text", "model"), body.keys().asSequence().toSet())
        assertEquals(text, body.getString("text"))
        assertEquals(model, body.getString("model"))
        assertTrue(create.writes)
        assertFalse(projects.writes)

        val query = AntigravityRequest(AntigravityAction.OPERATION, project)
        val lookup = query.request(session)
        assertEquals("GET", lookup.method)
        assertEquals("/api/providers/antigravity/operations/$op", lookup.url.encodedPath)
        assertEquals(null, lookup.url.query)
        val pending = JSONObject().put("provider", "antigravity").put("projectId", id)
            .put("conversationId", JSONObject.NULL).put("opId", op).put("mode", "create").put("status", "pending")
        assertTrue(create.validates(pending))
        assertTrue(query.validates(pending))
        assertFalse(AntigravityRequest(AntigravityAction.OPERATION, options()).validates(pending))
        val applied = JSONObject(pending.toString()).put("status", "applied").put("conversationId", created)
        assertTrue(query.validates(applied))
        assertFalse(query.validates(applied.put("conversationId", JSONObject.NULL)))
        assertFalse(query.validates(applied.put("conversationId", id)))
        assertFalse(query.validates(applied.put("projectId", op).put("conversationId", created)))
        assertFalse(query.validates(applied.put("projectId", id).put("opId", created)))
        assertFalse(query.validates(applied.put("opId", op).put("provider", "codex")))
    }

    @Test fun createRejectsMalformedTargetsAndDoesNotGuessAfterAnUnknown503() {
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", "../other").put("text", "test"))
        }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", id).put("model", "Model\n").put("text", "test"))
        }
        val create = AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", id).put("text", "test"))
        assertEquals("project_not_verified", create.httpError(404, null).code)
        assertFalse(create.httpError(503, null).definite)
        val unavailable = JSONObject().put("error", JSONObject().put("code", "create_unavailable"))
        assertTrue(create.httpError(503, unavailable).definite)
    }

    @Test fun statusErrorsDistinguishGatewayVersionRejectionAndUnknownDelivery() {
        val status = AntigravityRequest(AntigravityAction.STATUS, options())
        val send = AntigravityRequest(AntigravityAction.SEND, options())
        val operation = AntigravityRequest(AntigravityAction.OPERATION, options())
        val controlSubmit = AntigravityRequest(
            AntigravityAction.CONTROL_SUBMIT,
            options().put("action", "send_model").put("model", "claude-example-medium"),
        )
        assertEquals("GATEWAY_UNSUPPORTED", status.httpError(404, null).code)
        assertEquals("not_found", send.httpError(404, null).code)
        assertEquals("operation_not_found", operation.httpError(404, null).code)
        assertEquals("state_changed", send.httpError(409, JSONObject().put("error", JSONObject().put("code", "state_changed"))).code)
        assertTrue(send.httpError(422, null).definite)
        assertTrue(send.httpError(503, null).definite)
        assertFalse(send.httpError(502, null).definite)

        val offlineCode = JSONObject().put("error", JSONObject().put("code", "provider_offline"))
        val controlOffline = controlSubmit.httpError(503, offlineCode)
        assertEquals("offline", controlOffline.code)
        assertEquals("暂时无法连接电脑上的 Antigravity。", controlOffline.message)
        assertTrue(controlOffline.definite)
        assertEquals(503, controlOffline.httpStatus)

        val controlGeneric503 = controlSubmit.httpError(503, null)
        assertEquals("offline", controlGeneric503.code)
        assertEquals("暂时无法连接电脑上的 Antigravity。", controlGeneric503.message)
        assertTrue(controlGeneric503.definite)
        assertEquals(503, controlGeneric503.httpStatus)

        assertFalse(controlSubmit.httpError(502, null).definite)
    }

    @Test fun pathTraversalAndInvalidIdentifiersCannotBeSubmitted() {
        for (bad in listOf("../other", "$id/messages", "xyz")) {
            try {
                AntigravityRequest(AntigravityAction.SEND, options().put("conversationId", bad))
                throw AssertionError("Invalid ID was accepted")
            } catch (error: AntigravityFailure) {
                assertEquals("INVALID_REQUEST", error.code)
            }
        }
    }

    @Test fun notificationTargetCarriesProviderAndConsumesOnlyOnce() {
        val ref = NotificationConversation(session.origin, "antigravity", id)
        NotificationTargets.offer(ref)
        assertEquals(ref, NotificationTargets.consume())
        assertEquals(null, NotificationTargets.consume())
        NotificationTargets.offer(ref.copy(conversationId = "not-a-uuid"))
        assertEquals(null, NotificationTargets.consume())
    }

    private fun image(mimeType: String = "image/png", data: String = "iVBORw0KGgo=", name: String? = "shot.png"): JSONObject =
        JSONObject().put("mimeType", mimeType).put("data", data).apply { if (name != null) put("name", name) }

    private fun bodyOf(request: AntigravityRequest): JSONObject {
        val http = request.request(session)
        return JSONObject(Buffer().also { http.body!!.writeTo(it) }.readUtf8())
    }

    @Test fun sendAllowsValidatedImagesInIdleNativeAndQueueModesIncludingImageOnly() {
        val images = JSONArray()
            .put(image("image/png", "iVBORw0KGgo=", "one.png").put("path", "/forged/path"))
            .put(image("image/jpeg", "/9j/4AAQ", null))
            .put(image("image/webp", "UklGRg==", "three.webp"))

        for ((mode, revision) in listOf("idle" to "opaque-rev", "native" to id, "queue" to "opaque-rev")) {
            val withText = AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", mode).put("revision", revision).put("text", "请看图片").put("images", images),
            )
            val body = bodyOf(withText)
            assertEquals(setOf("opId", "mode", "revision", "text", "images"), body.keys().asSequence().toSet())
            assertEquals("请看图片", body.getString("text"))
            val parsedImages = body.getJSONArray("images")
            assertEquals(3, parsedImages.length())
            assertEquals(setOf("mimeType", "data", "name"), parsedImages.getJSONObject(0).keys().asSequence().toSet())
            assertEquals("image/png", parsedImages.getJSONObject(0).getString("mimeType"))
            assertEquals("one.png", parsedImages.getJSONObject(0).getString("name"))
            assertEquals(setOf("mimeType", "data"), parsedImages.getJSONObject(1).keys().asSequence().toSet())
            assertEquals("image/webp", parsedImages.getJSONObject(2).getString("mimeType"))

            val imageOnly = AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", mode).put("revision", revision).put("text", "").put("images", JSONArray().put(image())),
            )
            val imageOnlyBody = bodyOf(imageOnly)
            assertEquals("", imageOnlyBody.getString("text"))
            assertEquals(1, imageOnlyBody.getJSONArray("images").length())
        }
    }

    @Test fun controlSendModelAllowsValidatedImagesAndImageOnly() {
        val withText = AntigravityRequest(
            AntigravityAction.CONTROL_SUBMIT,
            options().put("action", "send_model").put("model", "claude-example-medium")
                .put("text", "换模型看图").put("images", JSONArray().put(image())),
        )
        val body = bodyOf(withText)
        assertEquals(setOf("opId", "revision", "action", "model", "text", "images"), body.keys().asSequence().toSet())
        assertEquals("换模型看图", body.getString("text"))
        assertEquals(1, body.getJSONArray("images").length())

        val imageOnly = AntigravityRequest(
            AntigravityAction.CONTROL_SUBMIT,
            options().put("action", "send_model").put("model", "claude-example-medium")
                .put("text", "").put("images", JSONArray().put(image("image/webp", "UklGRg==", null))),
        )
        val imageOnlyBody = bodyOf(imageOnly)
        assertEquals("", imageOnlyBody.getString("text"))
        assertEquals(1, imageOnlyBody.getJSONArray("images").length())
    }

    @Test fun imagesAreRejectedOnUnsupportedActionsAndModes() {
        val oneImage = JSONArray().put(image())
        val disallowed = listOf(
            AntigravityAction.SEND to options().put("mode", "steer").put("images", oneImage),
            AntigravityAction.STOP_NEXT to options().put("revision", op).put("images", oneImage),
            AntigravityAction.CREATE to options().put("projectId", id).put("images", oneImage),
            AntigravityAction.CONTROL_SUBMIT to options().put("action", "stop").put("images", oneImage),
            AntigravityAction.CONTROL_SUBMIT to options().put("action", "respond")
                .put("requestId", "req-1").put("result", JSONObject().put("decision", "accept")).put("images", oneImage),
        )
        for ((action, payload) in disallowed) {
            val error = assertThrows(AntigravityFailure::class.java) { AntigravityRequest(action, payload) }
            assertEquals("INVALID_REQUEST", error.code)
        }
    }

    @Test fun imagesValidationEnforcesCountMimeBase64SizeNameAndNonEmptyTextWithoutImages() {
        // 8 images at exact total base64 limit (1,000,000) succeeds.
        val eight = JSONArray().apply {
            repeat(8) { put(image("image/png", "A".repeat(125_000), "img-$it.png")) }
        }
        val maxOk = AntigravityRequest(
            AntigravityAction.SEND,
            options().put("mode", "idle").put("text", "").put("images", eight),
        )
        assertEquals(8, bodyOf(maxOk).getJSONArray("images").length())

        // 9 images fails.
        val nine = JSONArray().apply { repeat(9) { put(image()) } }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.SEND, options().put("mode", "idle").put("images", nine))
        }

        // Empty array or non-array fails.
        for (badImages in listOf<Any>(JSONArray(), JSONObject.NULL, "not-an-array", JSONObject())) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", "idle").put("images", badImages))
            }
        }

        // Oversized total base64 (> 1,000,000) across single and multiple entries fails.
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", "idle").put("images", JSONArray().put(image("image/png", "A".repeat(1_000_001)))),
            )
        }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", "idle").put("images", JSONArray()
                    .put(image("image/png", "A".repeat(600_000)))
                    .put(image("image/png", "A".repeat(400_001)))),
            )
        }

        // Invalid MIME types fail.
        for (badMime in listOf("image/gif", "image/svg+xml", "application/octet-stream", "")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", "idle").put("images", JSONArray().put(image(mimeType = badMime))))
            }
        }

        // Invalid base64 strings fail.
        for (badData in listOf("", "   ", "==", "=", "AA===", "A=A", "data:image/png;base64,AA==", "AA==\n", "AA_B", "AA-B")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", "idle").put("images", JSONArray().put(image(data = badData))))
            }
        }

        // Invalid names (> 180 chars, control chars, NUL, non-string) fail.
        for (badName in listOf<Any>("a".repeat(181), "bad\nname.png", "bad\u0000name.png", "bad\u007fname.png", 42)) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(
                    AntigravityAction.SEND,
                    options().put("mode", "idle").put("images", JSONArray().put(JSONObject().put("mimeType", "image/png").put("data", "AA==").put("name", badName))),
                )
            }
        }

        // Empty or blank text without images fails on SEND, CONTROL_SUBMIT send_model, and CREATE.
        for (blank in listOf("", "   ")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.SEND, options().put("mode", "idle").put("text", blank))
            }
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(
                    AntigravityAction.CONTROL_SUBMIT,
                    options().put("action", "send_model").put("model", "claude-example-medium").put("text", blank),
                )
            }
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.CREATE, options().put("projectId", id).put("text", blank))
            }
        }

        // Text with NUL or > 4000 chars still fails even when images are present.
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", "idle").put("text", "hi\u0000").put("images", JSONArray().put(image())),
            )
        }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(
                AntigravityAction.SEND,
                options().put("mode", "idle").put("text", "a".repeat(4001)).put("images", JSONArray().put(image())),
            )
        }
    }

    @Test fun uploadImageIsIdempotentTargetsImageIdRouteAndValidatesPayloadReceiptAndErrors() {
        val rawImageId = "60000000-0000-4000-8000-000000000ABC"
        val normalizedId = rawImageId.lowercase()
        val uploadOptions = JSONObject()
            .put("gateway", session.origin)
            .put("imageId", rawImageId)
            .put("mimeType", "image/png")
            .put("data", "iVBORw0KGgo=")
            .put("name", "screen.png")
            .put("url", "https://elsewhere.invalid")
            .put("path", "../forged")
        val upload = AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, uploadOptions)
        assertFalse(upload.writes)

        val request = upload.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/providers/antigravity/images/$normalizedId", request.url.encodedPath)
        assertEquals(null, request.url.query)
        assertEquals("sample-cookie", request.header("Cookie"))
        val body = bodyOf(upload)
        assertEquals(setOf("mimeType", "data", "name"), body.keys().asSequence().toSet())
        assertEquals("image/png", body.getString("mimeType"))
        assertEquals("iVBORw0KGgo=", body.getString("data"))
        assertEquals("screen.png", body.getString("name"))

        // Omitted, null, or empty name is excluded cleanly; jpeg and webp up to 1,000,000 base64 chars succeed.
        for ((mime, nameValue) in listOf("image/jpeg" to null, "image/webp" to JSONObject.NULL, "image/png" to "")) {
            val opts = JSONObject().put("gateway", session.origin).put("imageId", normalizedId)
                .put("mimeType", mime).put("data", "A".repeat(1_000_000))
            if (nameValue != null) opts.put("name", nameValue)
            val cleanBody = bodyOf(AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, opts))
            assertEquals(setOf("mimeType", "data"), cleanBody.keys().asSequence().toSet())
            assertEquals(mime, cleanBody.getString("mimeType"))
        }

        // Validates response { provider: "antigravity", imageId, mimeType, bytes }.
        for (mime in listOf("image/png", "image/jpeg", "image/webp")) {
            val response = JSONObject()
                .put("provider", "antigravity")
                .put("imageId", normalizedId)
                .put("mimeType", mime)
                .put("bytes", 512)
            assertTrue(upload.validates(response))
        }
        assertFalse(upload.validates(JSONObject().put("provider", "codex").put("imageId", normalizedId).put("mimeType", "image/png").put("bytes", 512)))
        assertFalse(upload.validates(JSONObject().put("provider", "antigravity").put("imageId", id).put("mimeType", "image/png").put("bytes", 512)))
        assertFalse(upload.validates(JSONObject().put("provider", "antigravity").put("imageId", normalizedId).put("mimeType", "image/gif").put("bytes", 512)))
        assertFalse(upload.validates(JSONObject().put("provider", "antigravity").put("imageId", normalizedId).put("bytes", 512)))

        // Rejects invalid imageId, mimeType, base64, oversized base64, bad names, or unexpected images array.
        for (badId in listOf("", "../other", "not-a-uuid", "$normalizedId/extra")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, JSONObject(uploadOptions.toString()).put("imageId", badId))
            }
        }
        for (badMime in listOf("image/gif", "application/pdf", "")) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, JSONObject(uploadOptions.toString()).put("mimeType", badMime))
            }
        }
        for (badData in listOf("", "====", "not base64!", "A".repeat(1_000_001))) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, JSONObject(uploadOptions.toString()).put("data", badData))
            }
        }
        for (badName in listOf<Any>("a".repeat(181), "bad\n.png", "bad\u0000.png", "bad\u007f.png", 99)) {
            assertThrows(AntigravityFailure::class.java) {
                AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, JSONObject(uploadOptions.toString()).put("name", badName))
            }
        }
        assertThrows(AntigravityFailure::class.java) {
            AntigravityRequest(AntigravityAction.UPLOAD_IMAGE, JSONObject(uploadOptions.toString()).put("images", JSONArray().put(image())))
        }

        // HTTP 404 maps to GATEWAY_UNSUPPORTED, HTTP 409 image_expired maps to image_expired, 502 stays definite (writes == false).
        val unsupported = upload.httpError(404, null)
        assertEquals("GATEWAY_UNSUPPORTED", unsupported.code)
        assertEquals("当前网关版本暂不支持独立上传图片。", unsupported.message)
        assertTrue(unsupported.definite)
        assertEquals(404, unsupported.httpStatus)

        val expiredPayload = JSONObject().put("error", JSONObject().put("code", "image_expired"))
        val expired = upload.httpError(409, expiredPayload)
        assertEquals("image_expired", expired.code)
        assertEquals("图片附件缓存已过期，请重新发送。", expired.message)
        assertTrue(expired.definite)
        assertEquals(409, expired.httpStatus)
        assertEquals("image_expired", AntigravityRequest(AntigravityAction.SEND, options()).httpError(409, expiredPayload).code)

        val gateway502 = upload.httpError(502, null)
        assertEquals("READ_FAILED", gateway502.code)
        assertTrue(gateway502.definite)
    }
}
