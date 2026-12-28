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
import org.junit.Assert.assertNull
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

    @Test
    fun fieldBoundsMatchGatewayRouterForScopeWorkspaceAndRevision() {
        val maxScope = "w".repeat(512)
        val overScope = "w".repeat(513)
        val maxWorkspace = "p".repeat(200)
        val overWorkspace = "p".repeat(201)
        val maxRevision = "r".repeat(120)
        val overRevision = "r".repeat(121)

        // Long Windows/WSL Claude scopes up to 512 chars must succeed on ask & verify
        val askWithMaxScope = ButlerRequest(
            baseOptions()
                .put("text", "进度")
                .put("pinned", JSONObject().put("agent", "claude").put("id", "t1").put("scope", maxScope))
                .put("openedFrom", JSONObject().put("agent", "claude").put("id", "t2").put("scope", maxScope))
                .put("explicitPin", JSONObject().put("agent", "claude").put("id", "t3").put("scope", maxScope)),
        )
        val askBody = bodyJson(askWithMaxScope.request(session))
        assertEquals(maxScope, askBody.getJSONObject("pinned").getString("scope"))
        assertEquals(maxScope, askBody.getJSONObject("openedFrom").getString("scope"))
        assertEquals(maxScope, askBody.getJSONObject("explicitPin").getString("scope"))

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("text", "进度")
                    .put("pinned", JSONObject().put("agent", "claude").put("id", "t1").put("scope", overScope)),
            )
        }

        // Verify target supports scope <= 512, workspace <= 200, revision string <= 120
        val verifyMax = ButlerRequest(
            baseOptions()
                .put("mode", "verify")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "claude")
                        .put("id", "conv-bounds")
                        .put("scope", maxScope)
                        .put("workspace", maxWorkspace)
                        .put("revision", maxRevision),
                ),
        )
        val verifyMaxTarget = bodyJson(verifyMax.request(session)).getJSONObject("target")
        assertEquals(maxScope, verifyMaxTarget.getString("scope"))
        assertEquals(maxWorkspace, verifyMaxTarget.getString("workspace"))
        assertEquals(maxRevision, verifyMaxTarget.getString("revision"))

        // Numeric revision (Int and Long) is accepted and preserved as JSON number
        val verifyNumericInt = ButlerRequest(
            baseOptions()
                .put("mode", "verify")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "codex")
                        .put("id", "conv-num-int")
                        .put("revision", 42),
                ),
        )
        assertEquals(42, bodyJson(verifyNumericInt.request(session)).getJSONObject("target").getInt("revision"))

        val verifyNumericLong = ButlerRequest(
            baseOptions()
                .put("mode", "verify")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "codex")
                        .put("id", "conv-num-long")
                        .put("revision", 1700000000123L),
                ),
        )
        assertEquals(
            1700000000123L,
            bodyJson(verifyNumericLong.request(session)).getJSONObject("target").getLong("revision"),
        )

        // Over-limit or wrong-type bounds must reject
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "verify")
                    .put("target", JSONObject().put("agent", "claude").put("id", "c1").put("scope", overScope)),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "verify")
                    .put("target", JSONObject().put("agent", "claude").put("id", "c1").put("workspace", overWorkspace)),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "verify")
                    .put("target", JSONObject().put("agent", "claude").put("id", "c1").put("revision", overRevision)),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "verify")
                    .put("target", JSONObject().put("agent", "claude").put("id", "c1").put("revision", true)),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "verify")
                    .put("target", JSONObject().put("agent", "claude").put("id", "c1").put("revision", JSONObject())),
            )
        }
    }

    @Test
    fun requestIdOptionalValidationOnAskVisionAndSync() {
        val minId = "req_1234" // 8 chars
        val maxId = "A".repeat(36) // 36 chars
        val validMid = "req-AbC_09123456"

        val askReq = ButlerRequest(baseOptions().put("text", "hi").put("requestId", minId))
        assertEquals(minId, bodyJson(askReq.request(session)).getString("requestId"))

        val visionReq = ButlerRequest(
            baseOptions()
                .put("text", "看图")
                .put("images", JSONArray().put(JSONObject().put("mimeType", "image/png").put("data", "AQID")))
                .put("requestId", maxId),
        )
        assertEquals(maxId, bodyJson(visionReq.request(session)).getString("requestId"))

        val syncReq = ButlerRequest(baseOptions().put("mode", "sync").put("requestId", validMid).put("evil", "drop"))
        val syncBody = bodyJson(syncReq.request(session))
        assertEquals(setOf("requestId"), syncBody.keys().asSequence().toSet())
        assertEquals(validMid, syncBody.getString("requestId"))

        val syncNoId = ButlerRequest(baseOptions().put("mode", "sync").put("requestId", JSONObject.NULL))
        assertEquals(emptySet<String>(), bodyJson(syncNoId.request(session)).keys().asSequence().toSet())

        val invalidIds = listOf<Any>(
            "",
            "short_7", // 7 chars
            "A".repeat(37), // 37 chars
            "bad id 1234",
            "bad/id_1234",
            "bad.id_1234",
            "req_1234\n",
            12345678,
        )
        for (bad in invalidIds) {
            assertThrows("ask should reject $bad", IllegalArgumentException::class.java) {
                ButlerRequest(baseOptions().put("text", "hi").put("requestId", bad))
            }
            assertThrows("vision should reject $bad", IllegalArgumentException::class.java) {
                ButlerRequest(
                    baseOptions()
                        .put("text", "看图")
                        .put("images", JSONArray().put(JSONObject().put("mimeType", "image/png").put("data", "AQID")))
                        .put("requestId", bad),
                )
            }
            assertThrows("sync should reject $bad", IllegalArgumentException::class.java) {
                ButlerRequest(baseOptions().put("mode", "sync").put("requestId", bad))
            }
        }
    }

    @Test
    fun v3GetRoutesProduceHttpGetWithNullBodyAndReadOnly() {
        val getRoutes = listOf(
            "status" to "/api/butler/status",
            "memory" to "/api/butler/memory",
            "radar" to "/api/butler/radar",
            "tasks" to "/api/butler/tasks",
        )
        for ((mode, expectedPath) in getRoutes) {
            val butler = ButlerRequest(
                baseOptions()
                    .put("mode", mode)
                    .put("url", "https://attacker.invalid")
                    .put("cookie", "forged=1")
                    .put("headers", JSONObject().put("X-Evil", "1"))
                    .put("path", "/api/admin")
                    .put("text", "should-not-attach-body"),
            )
            assertEquals(mode, butler.action)
            assertEquals("GET", butler.spec.method)
            assertTrue("$mode should be readOnly", butler.readOnly)
            assertFalse("$mode should not be modelCall", butler.modelCall)

            val req = butler.request(session)
            assertEquals("GET", req.method)
            assertNull("$mode GET request must have null body", req.body)
            assertEquals(expectedPath, req.url.encodedPath)
            assertEquals("sample-cookie", req.header("Cookie"))
        }
    }

    @Test
    fun v3MemoryPostRoutesEnforceExactPathsAndStrictKeyWhitelisting() {
        // memory_alias: add
        val aliasAdd = ButlerRequest(
            baseOptions()
                .put("mode", "memory_alias")
                .put("action", "add")
                .put("alias", "论文二")
                .put("project", "PaperB")
                .put("id", "alias_1")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "claude")
                        .put("id", "conv-1")
                        .put("scope", "s".repeat(512))
                        .put("workspace", "w".repeat(200))
                        .put("revision", 7)
                        .put("url", "https://evil.invalid")
                        .put("cookie", "strip"),
                )
                .put("url", "https://attacker.invalid")
                .put("cookie", "stolen=1")
                .put("headers", JSONObject().put("Authorization", "Bearer bad"))
                .put("path", "/api/admin")
                .put("unknown", "drop"),
        )
        assertEquals("memory_alias", aliasAdd.action)
        assertFalse(aliasAdd.readOnly)
        assertFalse(aliasAdd.modelCall)
        val aliasAddReq = aliasAdd.request(session)
        assertEquals("POST", aliasAddReq.method)
        assertEquals("/api/butler/memory/alias", aliasAddReq.url.encodedPath)
        val aliasAddBody = bodyJson(aliasAddReq)
        assertEquals(setOf("action", "alias", "project", "target", "id"), aliasAddBody.keys().asSequence().toSet())
        assertEquals("add", aliasAddBody.getString("action"))
        assertEquals("论文二", aliasAddBody.getString("alias"))
        assertEquals("PaperB", aliasAddBody.getString("project"))
        assertEquals("alias_1", aliasAddBody.getString("id"))
        val aliasTarget = aliasAddBody.getJSONObject("target")
        assertEquals(setOf("agent", "id", "scope", "workspace", "revision"), aliasTarget.keys().asSequence().toSet())
        assertEquals(7, aliasTarget.getInt("revision"))

        // memory_alias: remove by id without target or alias
        val aliasRemoveById = ButlerRequest(
            baseOptions()
                .put("mode", "memory_alias")
                .put("action", "remove")
                .put("id", "alias_1")
                .put("url", "https://evil.invalid"),
        )
        val aliasRemoveBody = bodyJson(aliasRemoveById.request(session))
        assertEquals(setOf("action", "id"), aliasRemoveBody.keys().asSequence().toSet())
        assertEquals("remove", aliasRemoveBody.getString("action"))
        assertEquals("alias_1", aliasRemoveBody.getString("id"))

        // memory_alias: set_primary requires target & alias; invalid action/bounds rejected
        val aliasPrimary = ButlerRequest(
            baseOptions()
                .put("mode", "memory_alias")
                .put("action", "set_primary")
                .put("alias", "主论文")
                .put("target", JSONObject().put("agent", "codex").put("id", "t-main")),
        )
        assertEquals("set_primary", bodyJson(aliasPrimary.request(session)).getString("action"))

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_alias").put("action", "add").put("alias", "no-target"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_alias").put("action", "drop").put("alias", "x"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_alias").put("action", "remove"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "memory_alias")
                    .put("action", "add")
                    .put("alias", "a".repeat(121))
                    .put("target", JSONObject().put("agent", "codex").put("id", "t1")),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "memory_alias")
                    .put("action", "add")
                    .put("alias", "ok")
                    .put("project", "p".repeat(121))
                    .put("target", JSONObject().put("agent", "codex").put("id", "t1")),
            )
        }

        // memory_fact
        val factAdd = ButlerRequest(
            baseOptions()
                .put("mode", "memory_fact")
                .put("action", "update")
                .put("id", "fact_42")
                .put("category", "preference")
                .put("key", "reply_style")
                .put("value", "简洁中文")
                .put("url", "https://attacker.invalid")
                .put("cookie", "stolen=1")
                .put("headers", JSONObject().put("X-Test", "1"))
                .put("path", "/api/admin")
                .put("secret", "strip"),
        )
        assertFalse(factAdd.readOnly)
        assertFalse(factAdd.modelCall)
        val factReq = factAdd.request(session)
        assertEquals("POST", factReq.method)
        assertEquals("/api/butler/memory/fact", factReq.url.encodedPath)
        val factBody = bodyJson(factReq)
        assertEquals(setOf("action", "id", "category", "key", "value"), factBody.keys().asSequence().toSet())
        assertEquals("update", factBody.getString("action"))
        assertEquals("preference", factBody.getString("category"))

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "delete"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "add").put("category", "alias"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "add").put("category", "secret"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "add").put("key", "k".repeat(121)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "add").put("value", "v".repeat(401)))
        }

        // memory_clear
        val memClear = ButlerRequest(
            baseOptions()
                .put("mode", "memory_clear")
                .put("scope", "facts")
                .put("url", "https://attacker.invalid")
                .put("cookie", "stolen=1")
                .put("headers", JSONObject())
                .put("unknown", "strip"),
        )
        assertFalse(memClear.readOnly)
        assertFalse(memClear.modelCall)
        val memClearReq = memClear.request(session)
        assertEquals("POST", memClearReq.method)
        assertEquals("/api/butler/memory/clear", memClearReq.url.encodedPath)
        val memClearBody = bodyJson(memClearReq)
        assertEquals(setOf("scope"), memClearBody.keys().asSequence().toSet())
        assertEquals("facts", memClearBody.getString("scope"))

        val memClearDefault = ButlerRequest(baseOptions().put("mode", "memory_clear").put("evil", "drop"))
        assertEquals(emptySet<String>(), bodyJson(memClearDefault.request(session)).keys().asSequence().toSet())

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "memory_clear").put("scope", "system"))
        }
    }

    @Test
    fun v3WatchAndTaskPostRoutesEnforceExactPathsAndStrictKeyWhitelisting() {
        // watch
        val watch = ButlerRequest(
            baseOptions()
                .put("mode", "watch")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "codex")
                        .put("id", "thread-watch")
                        .put("scope", "scope-w")
                        .put("workspace", "DeskDuo")
                        .put("revision", "rev-2")
                        .put("cookie", "strip"),
                )
                .put(
                    "triggers",
                    JSONArray()
                        .put("completed")
                        .put("background_finished")
                        .put("waiting")
                        .put("failed")
                        .put("disconnected"),
                )
                .put("note", "盯一下第六章审稿")
                .put("taskId", "task_99")
                .put("opId", "op_88")
                .put("url", "https://attacker.invalid")
                .put("cookie", "stolen=1")
                .put("headers", JSONObject().put("X-Bad", "1"))
                .put("path", "/api/admin")
                .put("extra", "drop"),
        )
        assertFalse(watch.readOnly)
        assertFalse(watch.modelCall)
        val watchReq = watch.request(session)
        assertEquals("POST", watchReq.method)
        assertEquals("/api/butler/watch", watchReq.url.encodedPath)
        val watchBody = bodyJson(watchReq)
        assertEquals(setOf("target", "triggers", "note", "taskId", "opId"), watchBody.keys().asSequence().toSet())
        assertEquals(5, watchBody.getJSONArray("triggers").length())
        assertEquals(
            setOf("agent", "id", "scope", "workspace", "revision"),
            watchBody.getJSONObject("target").keys().asSequence().toSet(),
        )

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "watch"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch")
                    .put("target", JSONObject().put("agent", "codex").put("id", "t1"))
                    .put("triggers", JSONArray().put("unknown_event")),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch")
                    .put("target", JSONObject().put("agent", "codex").put("id", "t1"))
                    .put("note", "n".repeat(201)),
            )
        }

        // watch_remove (strips muted, ttlMs, alertKey, workspace, revision, url/cookie/headers)
        val watchRemove = ButlerRequest(
            baseOptions()
                .put("mode", "watch_remove")
                .put("watchId", "watch_1")
                .put(
                    "target",
                    JSONObject()
                        .put("agent", "claude")
                        .put("id", "c-1")
                        .put("scope", "s-1")
                        .put("workspace", "strip-non-threadref")
                        .put("fresh", true),
                )
                .put("alertKey", "strip-on-remove")
                .put("muted", true)
                .put("ttlMs", 60000L)
                .put("url", "https://evil.invalid")
                .put("cookie", "stolen"),
        )
        val watchRemoveReq = watchRemove.request(session)
        assertEquals("POST", watchRemoveReq.method)
        assertEquals("/api/butler/watch/remove", watchRemoveReq.url.encodedPath)
        val watchRemoveBody = bodyJson(watchRemoveReq)
        assertEquals(setOf("watchId", "target"), watchRemoveBody.keys().asSequence().toSet())
        assertEquals(setOf("agent", "id", "scope"), watchRemoveBody.getJSONObject("target").keys().asSequence().toSet())

        // watch_ack (forwards optional alertKey <= 240 chars with no control chars; strips muted, ttlMs, unsafe keys)
        val watchAck = ButlerRequest(
            baseOptions()
                .put("mode", "watch_ack")
                .put("watchId", "watch_2")
                .put("alertKey", "pull:codex:thread-1:waiting")
                .put("muted", true)
                .put("ttlMs", 60000L)
                .put("headers", JSONObject())
                .put("path", "/api/admin"),
        )
        val watchAckReq = watchAck.request(session)
        assertEquals("POST", watchAckReq.method)
        assertEquals("/api/butler/watch/ack", watchAckReq.url.encodedPath)
        val watchAckBody = bodyJson(watchAckReq)
        assertEquals(setOf("watchId", "alertKey"), watchAckBody.keys().asSequence().toSet())
        assertEquals("pull:codex:thread-1:waiting", watchAckBody.getString("alertKey"))

        val maxAlertKey = "k".repeat(240)
        val watchAckMaxKey = ButlerRequest(
            baseOptions()
                .put("mode", "watch_ack")
                .put("watchId", "watch_2")
                .put("alertKey", maxAlertKey),
        )
        assertEquals(maxAlertKey, bodyJson(watchAckMaxKey.request(session)).getString("alertKey"))

        val watchAckBlankKey = ButlerRequest(
            baseOptions()
                .put("mode", "watch_ack")
                .put("watchId", "watch_2")
                .put("alertKey", "   "),
        )
        assertEquals(setOf("watchId"), bodyJson(watchAckBlankKey.request(session)).keys().asSequence().toSet())

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch_ack")
                    .put("watchId", "watch_2")
                    .put("alertKey", "k".repeat(241)),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch_ack")
                    .put("watchId", "watch_2")
                    .put("alertKey", "bad\nkey"),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch_ack")
                    .put("watchId", "watch_2")
                    .put("alertKey", "bad\u0000key"),
            )
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "watch_ack")
                    .put("watchId", "watch_2")
                    .put("alertKey", 12345),
            )
        }

        // watch_mute (accepts muted Boolean and ttlMs Int/Long, strips alertKey and unsafe keys)
        val watchMute = ButlerRequest(
            baseOptions()
                .put("mode", "watch_mute")
                .put("watchId", "watch_3")
                .put("target", JSONObject().put("agent", "antigravity").put("id", "ag-1").put("cookie", "strip"))
                .put("alertKey", "strip-on-mute")
                .put("muted", true)
                .put("ttlMs", 1800000)
                .put("url", "https://evil.invalid")
                .put("cookie", "forged")
                .put("headers", JSONObject()),
        )
        val watchMuteReq = watchMute.request(session)
        assertEquals("POST", watchMuteReq.method)
        assertEquals("/api/butler/watch/mute", watchMuteReq.url.encodedPath)
        val watchMuteBody = bodyJson(watchMuteReq)
        assertEquals(setOf("watchId", "target", "muted", "ttlMs"), watchMuteBody.keys().asSequence().toSet())
        assertTrue(watchMuteBody.getBoolean("muted"))
        assertEquals(1800000L, watchMuteBody.getLong("ttlMs"))
        assertEquals(setOf("agent", "id"), watchMuteBody.getJSONObject("target").keys().asSequence().toSet())

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "watch_mute").put("muted", "yes"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "watch_mute").put("ttlMs", "60000"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "watch_mute").put("ttlMs", -1L))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "watch_mute").put("ttlMs", 12.5))
        }

        // task_cancel
        val taskCancel = ButlerRequest(
            baseOptions()
                .put("mode", "task_cancel")
                .put("taskId", "task_cancel_1")
                .put("reason", "用户取消")
                .put("url", "https://evil.invalid")
                .put("cookie", "forged")
                .put("headers", JSONObject())
                .put("path", "/api/admin")
                .put("unknown", "strip"),
        )
        assertFalse(taskCancel.readOnly)
        assertFalse(taskCancel.modelCall)
        val taskCancelReq = taskCancel.request(session)
        assertEquals("POST", taskCancelReq.method)
        assertEquals("/api/butler/tasks/cancel", taskCancelReq.url.encodedPath)
        val taskCancelBody = bodyJson(taskCancelReq)
        assertEquals(setOf("taskId", "reason"), taskCancelBody.keys().asSequence().toSet())
        assertEquals("task_cancel_1", taskCancelBody.getString("taskId"))
        assertEquals("用户取消", taskCancelBody.getString("reason"))

        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "task_cancel"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "task_cancel").put("taskId", ""))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "task_cancel").put("taskId", "t".repeat(181)))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(
                baseOptions()
                    .put("mode", "task_cancel")
                    .put("taskId", "task_1")
                    .put("reason", "r".repeat(121)),
            )
        }

        // Model modes cannot be forced via explicit mode parameter
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "ask").put("text", "hi"))
        }
        assertThrows(IllegalArgumentException::class.java) {
            ButlerRequest(baseOptions().put("mode", "vision").put("text", "hi"))
        }
    }

    @Test
    fun v3ErrorCodesMapToBoundedMessagesAndNeverLeakRawDetails() {
        val butler = ButlerRequest(baseOptions().put("mode", "memory_fact").put("action", "add").put("value", "test"))
        val req = butler.request(session)

        val sensitiveErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    400,
                    """{"code":"memory_rejected_sensitive","error":"memory_rejected_sensitive","stderr":"sk-live-secret"}""",
                ),
            )
        }
        assertEquals("memory_rejected_sensitive", sensitiveErr.code)
        assertEquals("为保护隐私，管家不会保存凭据、令牌或敏感路径。", sensitiveErr.message)
        assertEquals(400, sensitiveErr.httpStatus)
        assertFalse(sensitiveErr.message.contains("sk-live-secret"))
        assertFalse(shouldClearPairedSession(sensitiveErr.httpStatus, sensitiveErr.code))

        val watchLimitErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    429,
                    """{"code":"watch_limit_reached","error":"watch_limit_reached","detail":"internal_limit_20"}""",
                ),
            )
        }
        assertEquals("watch_limit_reached", watchLimitErr.code)
        assertEquals("活跃盯办已达上限，请先取消不需要的盯办。", watchLimitErr.message)
        assertEquals(429, watchLimitErr.httpStatus)
        assertFalse(watchLimitErr.message.contains("internal_limit"))

        val ambiguousErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    409,
                    """{"error":{"code":"ambiguous_alias"},"detail":"/Users/secret/path"}""",
                ),
            )
        }
        assertEquals("ambiguous_alias", ambiguousErr.code)
        assertEquals("同名目标有多个候选，请先明确指定。", ambiguousErr.message)
        assertEquals(409, ambiguousErr.httpStatus)
        assertFalse(ambiguousErr.message.contains("/Users/secret"))

        val opConflictErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    409,
                    """{"error":"op_conflict","code":"op_conflict","detail":"internal_op_secret"}""",
                ),
            )
        }
        assertEquals("op_conflict", opConflictErr.code)
        assertEquals("该操作已绑定到其他会话，请刷新后重试。", opConflictErr.message)
        assertEquals(409, opConflictErr.httpStatus)
        assertFalse(opConflictErr.message.contains("internal_op_secret"))
        assertFalse(shouldClearPairedSession(opConflictErr.httpStatus, opConflictErr.code))

        val dirUnverifiableErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    503,
                    """{"code":"directory_unverifiable","error":"directory_unverifiable","detail":"stale_snapshot_secret"}""",
                ),
            )
        }
        assertEquals("directory_unverifiable", dirUnverifiableErr.code)
        assertEquals("当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。", dirUnverifiableErr.message)
        assertEquals(503, dirUnverifiableErr.httpStatus)
        assertFalse(dirUnverifiableErr.message.contains("stale_snapshot_secret"))
        assertFalse(shouldClearPairedSession(dirUnverifiableErr.httpStatus, dirUnverifiableErr.code))

        val dirUnverifiableReasonErr = assertThrows(ButlerError::class.java) {
            butler.consumeJson(
                jsonResponse(
                    req,
                    409,
                    """{"ok":false,"reason":"directory_unverifiable","detail":"cursor_loop_secret"}""",
                ),
            )
        }
        assertEquals("directory_unverifiable", dirUnverifiableReasonErr.code)
        assertEquals("当前会话目录尚未同步完成，暂时无法确认目标，请稍后重试。", dirUnverifiableReasonErr.message)
        assertEquals(409, dirUnverifiableReasonErr.httpStatus)
        assertFalse(dirUnverifiableReasonErr.message.contains("cursor_loop_secret"))
        assertFalse(shouldClearPairedSession(dirUnverifiableReasonErr.httpStatus, dirUnverifiableReasonErr.code))
    }
}
