package local.deskduo.app

import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Protocol
import okhttp3.Request
import okhttp3.Response
import okhttp3.ResponseBody.Companion.toResponseBody
import okio.Buffer
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class ButlerRequestTest {
    private val session = GatewaySession(
        "TestMac",
        "https://test.ts.net:4546/",
        "sample-cookie",
        0,
        fingerprint = "a".repeat(64),
    )

    private fun baseOptions() = JSONObject().put("gateway", session.origin)

    private fun bodyJson(request: Request): JSONObject {
        val buffer = Buffer()
        request.body!!.writeTo(buffer)
        return JSONObject(buffer.readUtf8())
    }

    private fun jsonResponse(request: Request, code: Int, body: String): Response =
        Response.Builder()
            .request(request)
            .protocol(Protocol.HTTP_1_1)
            .code(code)
            .message("HTTP $code")
            .body(body.toResponseBody("application/json; charset=utf-8".toMediaType()))
            .build()

    @Test
    fun askForwardsV2KeysAndBlocksUnknownOrUnsafeKeys() {
        val options = baseOptions()
            .put("style", "大肥鱼简洁口吻")
            .put("text", "让第二个检查第六章")
            .put("previous", JSONArray().put("用户：有哪些在跑").put("管家：有两条"))
            .put(
                "pinned",
                JSONObject()
                    .put("agent", "codex")
                    .put("id", "thread-legacy")
                    .put("scope", "scope-1")
                    .put("secret", "must-strip"),
            )
            .put(
                "openedFrom",
                JSONObject()
                    .put("agent", "claude")
                    .put("id", "thread-open")
                    .put("scope", "claude-scope")
                    .put("fresh", true)
                    .put("url", "https://evil.invalid"),
            )
            .put(
                "explicitPin",
                JSONObject()
                    .put("agent", "antigravity")
                    .put("id", "thread-pin")
                    .put("cookie", "forged"),
            )
            .put("activeViewId", "view_AbCdEf123456")
            .put(
                "intentHint",
                JSONObject()
                    .put("kind", "status")
                    .put("filter", "waiting")
                    .put("agent", "codex")
                    .put("evil", "drop-me"),
            )
            // Unknown / unsafe top-level keys that MUST NOT be forwarded
            .put("url", "https://attacker.invalid/steal")
            .put("cookie", "stolen=1")
            .put("headers", JSONObject().put("Authorization", "Bearer bad"))
            .put("path", "/api/admin")
            .put("target", JSONObject().put("agent", "codex").put("id", "should-not-leak-on-ask"))
            .put("presentedSnapshot", JSONObject().put("snapshotEpoch", 1))
            .put("rawStderr", "never-forward")

        val butler = ButlerRequest(options)
        assertEquals("ask", butler.action)
        assertFalse(butler.readOnly)
        assertTrue(butler.modelCall)

        val httpRequest = butler.request(session)
        assertEquals("POST", httpRequest.method)
        assertEquals("test.ts.net", httpRequest.url.host)
        assertEquals("/api/butler/ask", httpRequest.url.encodedPath)
        assertEquals("sample-cookie", httpRequest.header("Cookie"))

        val body = bodyJson(httpRequest)
        assertEquals(
            setOf("style", "text", "previous", "pinned", "openedFrom", "explicitPin", "activeViewId", "intentHint"),
            body.keys().asSequence().toSet(),
        )
        assertEquals("大肥鱼简洁口吻", body.getString("style"))
        assertEquals("让第二个检查第六章", body.getString("text"))
        assertEquals(2, body.getJSONArray("previous").length())
        assertEquals("view_AbCdEf123456", body.getString("activeViewId"))

        val pinned = body.getJSONObject("pinned")
        assertEquals(setOf("agent", "id", "scope"), pinned.keys().asSequence().toSet())
        assertEquals("codex", pinned.getString("agent"))
        assertEquals("thread-legacy", pinned.getString("id"))

        val openedFrom = body.getJSONObject("openedFrom")
        assertEquals(setOf("agent", "id", "scope", "fresh"), openedFrom.keys().asSequence().toSet())
        assertEquals("claude", openedFrom.getString("agent"))
        assertTrue(openedFrom.getBoolean("fresh"))

        val explicitPin = body.getJSONObject("explicitPin")
        assertEquals(setOf("agent", "id"), explicitPin.keys().asSequence().toSet())
        assertEquals("antigravity", explicitPin.getString("agent"))

        val hint = body.getJSONObject("intentHint")
        assertEquals(setOf("kind", "filter", "agent"), hint.keys().asSequence().toSet())
        assertEquals("status", hint.getString("kind"))
        assertEquals("waiting", hint.getString("filter"))
        assertEquals("codex", hint.getString("agent"))
    }

    @Test
    fun intentHintSupportsBriefAndReadAndRejectsDraft() {
        val readOptions = baseOptions()
            .put("text", "看看这条进度")
            .put(
                "intentHint",
                JSONObject()
                    .put("kind", "read")
                    .put(
                        "target",
                        JSONObject()
                            .put("agent", "claude")
                            .put("id", "conv-42")
                            .put("scope", "s1")
                            .put("extra", "strip"),
                    )
                    .put("extraHint", "strip"),
            )
        val readBody = bodyJson(ButlerRequest(readOptions).request(session))
        val readHint = readBody.getJSONObject("intentHint")
        assertEquals(setOf("kind", "target"), readHint.keys().asSequence().toSet())
        assertEquals("read", readHint.getString("kind"))
        assertEquals(setOf("agent", "id", "scope"), readHint.getJSONObject("target").keys().asSequence().toSet())

        val briefOptions = baseOptions()
            .put("text", "简报")
            .put("intentHint", JSONObject().put("kind", "brief").put("agent", ""))
        val briefBody = bodyJson(ButlerRequest(briefOptions).request(session))
        assertEquals("brief", briefBody.getJSONObject("intentHint").getString("kind"))
        assertEquals("", briefBody.getJSONObject("intentHint").getString("agent"))

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("text", "发送")
                    .put("intentHint", JSONObject().put("kind", "draft")),
            )
        }
    }

    @Test
    fun visionForwardsImagesAndV2KeysToVisionRoute() {
        val images = JSONArray().put(JSONObject().put("mimeType", "image/png").put("data", "AQID"))
        val options = baseOptions()
            .put("text", "看图")
            .put("activeViewId", "view_vision_1234")
            .put("images", images)
            .put("evil", "ignored")
        val butler = ButlerRequest(options)
        assertEquals("vision", butler.action)
        assertFalse(butler.readOnly)
        assertTrue(butler.modelCall)

        val request = butler.request(session)
        assertEquals("/api/butler/vision", request.url.encodedPath)
        val body = bodyJson(request)
        assertEquals(setOf("text", "activeViewId", "images"), body.keys().asSequence().toSet())
        assertEquals(1, body.getJSONArray("images").length())
    }

    @Test
    fun verifyRouteForwardsOnlySanitizedTargetAndRejectsInvalidVerifyCalls() {
        val options = baseOptions()
            .put("mode", "verify")
            .put(
                "target",
                JSONObject()
                    .put("agent", "claude")
                    .put("id", "conv-99")
                    .put("scope", "scope-abc")
                    .put("workspace", "PaperB")
                    .put("revision", "rev-7")
                    .put("cookie", "strip")
                    .put("url", "https://evil.invalid"),
            )
            .put("text", "should-not-forward")
            .put("url", "https://evil.invalid")
            .put("openedFrom", JSONObject().put("agent", "codex").put("id", "x"))

        val butler = ButlerRequest(options)
        assertEquals("verify", butler.action)
        assertTrue(butler.readOnly)
        assertFalse(butler.modelCall)

        val request = butler.request(session)
        assertEquals("POST", request.method)
        assertEquals("/api/butler/verify", request.url.encodedPath)
        assertEquals("sample-cookie", request.header("Cookie"))

        val body = bodyJson(request)
        assertEquals(setOf("target"), body.keys().asSequence().toSet())
        val target = body.getJSONObject("target")
        assertEquals(setOf("agent", "id", "scope", "workspace", "revision"), target.keys().asSequence().toSet())
        assertEquals("claude", target.getString("agent"))
        assertEquals("conv-99", target.getString("id"))
        assertEquals("scope-abc", target.getString("scope"))
        assertEquals("PaperB", target.getString("workspace"))
        assertEquals("rev-7", target.getString("revision"))

        // Missing or invalid target must fail closed
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "verify"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "verify").put("target", JSONObject().put("agent", "unknown").put("id", "1")))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "verify").put("target", JSONObject().put("agent", "codex").put("id", "")))
        }
    }

    @Test
    fun statusSyncClearRoutesAndInvalidModesAreStrictlyEnforced() {
        val status = ButlerRequest(baseOptions().put("mode", "status"))
        assertTrue(status.readOnly)
        assertFalse(status.modelCall)
        assertEquals("GET", status.request(session).method)
        assertEquals("/api/butler/status", status.request(session).url.encodedPath)

        val sync = ButlerRequest(baseOptions().put("mode", "sync").put("evil", "drop"))
        assertTrue(sync.readOnly)
        assertFalse(sync.modelCall)
        assertEquals("/api/butler/sync", sync.request(session).url.encodedPath)
        assertEquals(emptySet<String>(), bodyJson(sync.request(session)).keys().asSequence().toSet())

        val clear = ButlerRequest(baseOptions().put("mode", "clear").put("evil", "drop"))
        assertFalse(clear.readOnly)
        assertFalse(clear.modelCall)
        assertEquals("/api/butler/clear", clear.request(session).url.encodedPath)
        assertEquals(emptySet<String>(), bodyJson(clear.request(session)).keys().asSequence().toSet())

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "../admin"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(JSONObject().put("text", "missing gateway"))
        }
    }

    @Test
    fun http413DifferentiatesTextContextImagesAndGenericPayloadWithoutMislabelingTextAsImage() {
        val butler = ButlerRequest(baseOptions().put("text", "hello"))
        val req = butler.request(session)

        val textErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 413, """{"error":"text_too_long","code":"text_too_long"}"""))
        }
        assertEquals("text_too_long", textErr.code)
        assertEquals("消息内容过长，请精简后再发。", textErr.message)
        assertEquals(413, textErr.httpStatus)
        assertFalse("text_too_long must not mention 图片", textErr.message.contains("图片"))

        val contextErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 413, """{"error":"context_too_long","code":"context_too_long"}"""))
        }
        assertEquals("context_too_long", contextErr.code)
        assertEquals("上下文较长，建议清空管家对话后重试。", contextErr.message)
        assertEquals(413, contextErr.httpStatus)
        assertFalse("context_too_long must not mention 图片", contextErr.message.contains("图片"))

        val imagesErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 413, """{"error":"images_too_large","code":"images_too_large"}"""))
        }
        assertEquals("images_too_large", imagesErr.code)
        assertEquals("图片太大，请少选几张或压缩后再试。", imagesErr.message)
        assertEquals(413, imagesErr.httpStatus)

        val payloadErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 413, """{"error":"payload_too_large","code":"payload_too_large"}"""))
        }
        assertEquals("payload_too_large", payloadErr.code)
        assertEquals("请求内容过大，请精简内容或图片后再试。", payloadErr.message)
        assertEquals(413, payloadErr.httpStatus)

        // Legacy V1 gateway returns 413 { error: "invalid_input" }; must map to payload_too_large, NOT images_too_large or invalid_input
        val legacy413 = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 413, """{"error":"invalid_input"}"""))
        }
        assertEquals("payload_too_large", legacy413.code)
        assertEquals("请求内容过大，请精简内容或图片后再试。", legacy413.message)
        assertEquals(413, legacy413.httpStatus)
    }

    @Test
    fun modelAndGatewayErrorsMapToDistinctBoundedCodesAndNeverLeakStderr() {
        val butler = ButlerRequest(baseOptions().put("text", "进度"))
        val req = butler.request(session)

        data class Case(
            val status: Int,
            val body: String,
            val expectedCode: String,
            val expectedMessage: String,
        )

        val cases = listOf(
            Case(
                502,
                """{"error":"auth_required","code":"auth_required","stderr":"SECRET_TOKEN_123 /Users/alice"}""",
                "auth_required",
                "电脑端管家模型登录已失效，请在电脑检查 WorkBuddy / DSH 登录状态。",
            ),
            Case(
                502,
                """{"error":"quota_exceeded","code":"quota_exceeded","stderr":"billing_secret_456"}""",
                "quota_exceeded",
                "管家模型额度暂不可用或已达上限，请稍后再试。",
            ),
            Case(
                504,
                """{"error":"timeout","code":"timeout"}""",
                "timeout",
                "管家思考超时，请稍后重试或缩小查询范围。",
            ),
            Case(
                504,
                """{"error":"cancelled","code":"cancelled"}""",
                "cancelled",
                "管家请求已取消，未自动重试。",
            ),
            Case(
                503,
                """{"error":"dsh_missing","code":"dsh_missing"}""",
                "dsh_missing",
                "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。",
            ),
            Case(
                503,
                """{"error":"missing"}""",
                "dsh_missing",
                "电脑未检测到可用的管家模型组件，仍可查看本机任务状态。",
            ),
            Case(
                503,
                """{"error":"disabled"}""",
                "disabled",
                "电脑已关闭管家。",
            ),
            Case(
                422,
                """{"error":"bad_format","code":"bad_format"}""",
                "bad_format",
                "管家回复格式异常，请换一种说法重试。",
            ),
            Case(
                422,
                """{"error":"invalid_reply"}""",
                "bad_format",
                "管家回复格式异常，请换一种说法重试。",
            ),
            Case(
                502,
                """{"error":"unavailable","code":"unavailable","stderr":"raw stack trace"}""",
                "unavailable",
                "电脑端管家模型暂时不可用，请稍后重试。",
            ),
            Case(
                502,
                """{"error":"model_failed"}""",
                "unavailable",
                "电脑端管家模型暂时不可用，请稍后重试。",
            ),
            Case(
                429,
                """{"error":"busy","code":"busy"}""",
                "busy",
                "上一条提问还在处理，请稍后再试。",
            ),
            Case(
                401,
                """{"error":"expired","code":"expired"}""",
                "expired",
                "配对已失效，请重新连接电脑。",
            ),
            Case(
                400,
                """{"error":"invalid_input","code":"invalid_input"}""",
                "invalid_input",
                "请检查图片或提问内容。",
            ),
        )

        for (case in cases) {
            val err = assertThrows(ButlerError::class.java) {
                butler.consumeJson(jsonResponse(req, case.status, case.body))
            }
            assertEquals("code mismatch for ${case.body}", case.expectedCode, err.code)
            assertEquals("message mismatch for ${case.body}", case.expectedMessage, err.message)
            assertEquals("status mismatch for ${case.body}", case.status, err.httpStatus)
            assertFalse(err.message.contains("SECRET_TOKEN_123"))
            assertFalse(err.message.contains("billing_secret_456"))
            assertFalse(err.message.contains("raw stack trace"))
            assertFalse(err.message.contains("/Users/alice"))
        }

        // Unrecognized raw code must NEVER be echoed into ButlerError.code or message
        val unknownErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 502, """{"code":"secret_stderr_dump","error":"secret_stderr_dump"}"""))
        }
        assertEquals("unavailable", unknownErr.code)
        assertFalse(unknownErr.code.contains("secret"))
        assertFalse(unknownErr.message.contains("secret"))
    }

    @Test
    fun responseTooLargeThrowsBoundedCode() {
        val butler = ButlerRequest(baseOptions().put("text", "hello"))
        val req = butler.request(session)
        val hugeBody = "x".repeat(512 * 1024 + 8)
        val err = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 200, hugeBody))
        }
        assertEquals("response_too_large", err.code)
        assertEquals(200, err.httpStatus)
    }

    @Test
    fun shouldClearPairedSessionOnlyForGateway401ExpiryNeverForExternalModelAuth() {
        assertTrue(shouldClearPairedSession(401, "expired"))
        assertTrue(shouldClearPairedSession(401, "unauthorized"))
        assertTrue(shouldClearPairedSession(401, "  EXPIRED  "))
        assertTrue(shouldClearPairedSession(401, ""))
        assertTrue(shouldClearPairedSession(401, null))

        assertFalse(shouldClearPairedSession(502, "auth_required"))
        assertFalse(shouldClearPairedSession(502, "quota_exceeded"))
        assertFalse(shouldClearPairedSession(504, "timeout"))
        assertFalse(shouldClearPairedSession(503, "dsh_missing"))
        assertFalse(shouldClearPairedSession(502, "expired"))
        assertFalse(shouldClearPairedSession(401, "auth_required"))
        assertFalse(shouldClearPairedSession(401, "quota_exceeded"))
        assertFalse(shouldClearPairedSession(401, "unavailable"))
        assertFalse(shouldClearPairedSession(403, "paired_phone_required"))
        assertFalse(shouldClearPairedSession(200, null))

        // End-to-end verification through ButlerRequest.consumeJson -> shouldClearPairedSession
        val butler = ButlerRequest(baseOptions().put("text", "test"))
        val req = butler.request(session)

        val modelAuthOn401 = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 401, """{"code":"auth_required","error":"auth_required"}"""))
        }
        assertEquals("auth_required", modelAuthOn401.code)
        assertFalse(shouldClearPairedSession(modelAuthOn401.httpStatus, modelAuthOn401.code))

        val modelAuthOn502 = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 502, """{"code":"auth_required","error":"auth_required"}"""))
        }
        assertFalse(shouldClearPairedSession(modelAuthOn502.httpStatus, modelAuthOn502.code))

        val gatewayExpired401 = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 401, """{"error":"expired"}"""))
        }
        assertEquals("expired", gatewayExpired401.code)
        assertTrue(shouldClearPairedSession(gatewayExpired401.httpStatus, gatewayExpired401.code))

        val gatewayMiddleware401 = assertThrows(ButlerError::class.java) {
            butler.consumeJson(jsonResponse(req, 401, """{"error":"Authentication required."}"""))
        }
        assertEquals("expired", gatewayMiddleware401.code)
        assertTrue(shouldClearPairedSession(gatewayMiddleware401.httpStatus, gatewayMiddleware401.code))
    }

    @Test
    fun butlerFailurePayloadEmitsDeterministicCodesForAllFailureTypes() {
        val butlerErr = ButlerError("quota_exceeded", "管家模型额度暂不可用或已达上限，请稍后再试。", 502)
        assertEquals(butlerErr.message to "quota_exceeded", butlerFailurePayload(butlerErr))

        val pinErr = IOException(LanCertificateMismatch())
        val (pinMsg, pinCode) = butlerFailurePayload(pinErr)
        assertEquals("pin_mismatch", pinCode)
        assertTrue(pinMsg.contains("指纹"))

        val netErr = IOException("connection reset")
        val (_, netCode) = butlerFailurePayload(netErr)
        assertEquals("network_error", netCode)
    }
}
