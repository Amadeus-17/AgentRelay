package local.deskduo.app

import okhttp3.Dns
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.net.SocketAddress
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.security.MessageDigest
import java.security.cert.CertificateException
import java.security.cert.X509Certificate
import java.util.Locale
import java.util.concurrent.TimeUnit
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import javax.net.SocketFactory
import javax.net.ssl.SNIHostName
import javax.net.ssl.SSLContext
import javax.net.ssl.SSLParameters
import javax.net.ssl.SSLSocket
import javax.net.ssl.X509TrustManager

internal const val RELAY_ALPN = "agentrelay-relay/1"
private const val RELAY_HANDSHAKE_READ_TIMEOUT_MS = 5_000
private const val RELAY_RENDEZVOUS_READ_TIMEOUT_MS = 10_000
private const val RELAY_DEFAULT_CONNECT_TIMEOUT_MS = 15_000
private const val RELAY_MAX_LINE_BYTES = 256

internal val relayIdRegex = Regex("[A-Za-z0-9._-]{1,64}")
private val relayPinRegex = Regex("[0-9a-f]{64}")
private val relayHex32Regex = Regex("[0-9a-f]{32}")
private val relaySecretRegex = Regex("[A-Za-z0-9_-]{32,64}")
private val relayDnsLabelRegex = Regex("[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?")
private val relayIpv4PartRegex = Regex("0|[1-9][0-9]{0,2}")
private val relayHexGroupRegex = Regex("[0-9a-f]{1,4}")

internal class RelayAuthException(
    val code: String,
    message: String = "Relay rejected authentication: $code",
) : IOException(message)

internal class RelayPinMismatchException(
    message: String = "Relay server certificate fingerprint mismatch",
) : CertificateException(message)

internal fun relayAuthUnauthorized(error: Throwable): Boolean =
    generateSequence(error) { it.cause }.any { it is RelayAuthException && it.code == "unauthorized" }

internal fun deriveRelayKey(rawSecret: String): ByteArray =
    MessageDigest.getInstance("SHA-256").digest("ar-key-v1|$rawSecret".toByteArray(Charsets.UTF_8))

internal fun computeRelayMacHex(
    derivedKey: ByteArray,
    role: String,
    gatewayId: String,
    subjectId: String,
    nonce64hex: String,
    relayFingerprint: String,
): String {
    val mac = Mac.getInstance("HmacSHA256")
    mac.init(SecretKeySpec(derivedKey, "HmacSHA256"))
    val payload = "AR1|$role|$gatewayId|$subjectId|$nonce64hex|$relayFingerprint"
    return mac.doFinal(payload.toByteArray(Charsets.UTF_8))
        .joinToString("") { "%02x".format(it.toInt() and 0xff) }
}

internal fun isValidIpv4Literal(host: String, allowLoopback: Boolean = false): Boolean {
    val parts = host.split('.')
    if (parts.size != 4) return false
    val octets = parts.map { part ->
        if (!relayIpv4PartRegex.matches(part)) return false
        val value = part.toIntOrNull() ?: return false
        if (value !in 0..255) return false
        value
    }
    val first = octets[0]
    val second = octets[1]
    if (first == 0 || first >= 224) return false
    if (first == 169 && second == 254) return false // Reject link-local 169.254.0.0/16
    if (!allowLoopback && first == 127) return false // Reject loopback 127.0.0.0/8 unless opted in
    return true
}

internal fun isValidIpv6Literal(host: String, allowLoopback: Boolean = false): Boolean {
    if (host.length !in 2..39 || host.count { it == ':' } < 2) return false
    if (host.any { it !in '0'..'9' && it !in 'a'..'f' && it != ':' }) return false
    val doubleColonIndex = host.indexOf("::")
    if (doubleColonIndex >= 0 && host.indexOf("::", doubleColonIndex + 2) >= 0) return false
    if (host.startsWith(':') && !host.startsWith("::")) return false
    if (host.endsWith(':') && !host.endsWith("::")) return false

    fun parsePartGroups(segment: String): List<Int>? {
        if (segment.isEmpty()) return emptyList()
        val raw = segment.split(':')
        val groups = ArrayList<Int>(raw.size)
        for (token in raw) {
            if (token.isEmpty() || !relayHexGroupRegex.matches(token)) return null
            groups.add(token.toInt(16))
        }
        return groups
    }

    val allGroups: List<Int> = if (doubleColonIndex >= 0) {
        val left = parsePartGroups(host.substring(0, doubleColonIndex)) ?: return false
        val right = parsePartGroups(host.substring(doubleColonIndex + 2)) ?: return false
        val missing = 8 - (left.size + right.size)
        if (missing < 1) return false
        left + List(missing) { 0 } + right
    } else {
        val parsed = parsePartGroups(host) ?: return false
        if (parsed.size != 8) return false
        parsed
    }
    if (allGroups.all { it == 0 }) return false // Reject unspecified ::
    if (!allowLoopback && allGroups.take(7).all { it == 0 } && allGroups[7] == 1) return false // Reject loopback ::1
    if ((allGroups[0] and 0xff00) == 0xff00) return false // Reject multicast ff00::/8
    if ((allGroups[0] and 0xffc0) == 0xfe80) return false // Reject link-local fe80::/10
    if (allGroups[0] == 0 && allGroups[1] == 0 && allGroups[2] == 0 &&
        allGroups[3] == 0 && allGroups[4] == 0 && allGroups[5] == 0xffff
    ) {
        return false // Reject ALL IPv4-mapped IPv6 ::ffff:0:0/96
    }
    return true
}

internal fun isValidRelayHost(raw: String, allowLoopback: Boolean = false): Boolean {
    if (raw.isEmpty() || raw.length > 253) return false
    if (raw.any { it.isWhitespace() || it.code < 0x20 || it.code == 0x7f }) return false
    if (raw.contains("://") || raw.any { it == '/' || it == '\\' || it == '?' || it == '#' || it == '@' || it == '[' || it == ']' || it == '%' }) {
        return false
    }
    val lower = raw.lowercase(Locale.US)
    if (':' in lower) return isValidIpv6Literal(lower, allowLoopback)
    if (lower.all { it in '0'..'9' || it == '.' }) return isValidIpv4Literal(lower, allowLoopback)
    if (lower.startsWith('.') || lower.endsWith('.')) return false
    val labels = lower.split('.')
    if (labels.size < 2) return false
    if (labels.any { !relayDnsLabelRegex.matches(it) }) return false
    if (labels.last().all { it in '0'..'9' }) return false
    return true
}

internal fun isIpLiteral(host: String): Boolean {
    val lower = host.lowercase(Locale.US)
    return isValidIpv4Literal(lower, allowLoopback = true) || isValidIpv6Literal(lower, allowLoopback = true)
}

internal fun isAllowedResolvedRelayAddress(address: InetAddress, allowLoopback: Boolean = false): Boolean {
    if (address.isAnyLocalAddress || address.isMulticastAddress || address.isLinkLocalAddress) return false
    if (!allowLoopback && address.isLoopbackAddress) return false
    val bytes = address.address
    return when (bytes.size) {
        4 -> {
            val first = bytes[0].toInt() and 0xff
            val second = bytes[1].toInt() and 0xff
            if (first == 0 || first >= 224) return false
            if (first == 169 && second == 254) return false
            if (!allowLoopback && first == 127) return false
            true
        }
        16 -> {
            if (bytes.all { it.toInt() == 0 }) return false
            val g0 = ((bytes[0].toInt() and 0xff) shl 8) or (bytes[1].toInt() and 0xff)
            if ((g0 and 0xff00) == 0xff00) return false
            if ((g0 and 0xffc0) == 0xfe80) return false
            val isIpv4Mapped = (0 until 10).all { bytes[it].toInt() == 0 } &&
                (bytes[10].toInt() and 0xff) == 0xff &&
                (bytes[11].toInt() and 0xff) == 0xff
            if (isIpv4Mapped) return false
            val isLoopback = (0 until 15).all { bytes[it].toInt() == 0 } && (bytes[15].toInt() and 0xff) == 1
            if (!allowLoopback && isLoopback) return false
            true
        }
        else -> false
    }
}

internal fun interleaveRelayAddresses(addresses: List<InetAddress>): List<InetAddress> {
    if (addresses.size <= 1) return addresses
    val v6 = addresses.filter { it.address.size == 16 }
    val v4 = addresses.filter { it.address.size == 4 }
    val other = addresses.filter { it.address.size != 4 && it.address.size != 16 }
    if (v6.isEmpty() || v4.isEmpty()) return addresses
    val firstIsV6 = addresses.first().address.size == 16
    val primary = if (firstIsV6) v6 else v4
    val secondary = if (firstIsV6) v4 else v6
    val result = ArrayList<InetAddress>(addresses.size)
    val maxLen = maxOf(primary.size, secondary.size)
    for (i in 0 until maxLen) {
        if (i < primary.size) result.add(primary[i])
        if (i < secondary.size) result.add(secondary[i])
    }
    result.addAll(other)
    return result
}

internal fun verifyRelayNegotiatedAlpn(negotiated: String?) {
    if (negotiated.isNullOrEmpty() || negotiated == RELAY_ALPN) return
    throw IOException("Unexpected relay ALPN: $negotiated")
}

internal data class RelayEndpoint(
    val id: String,
    val name: String,
    val host: String,
    val port: Int,
    val fingerprint: String,
    val gatewayId: String,
    val deviceId: String? = null,
    val deviceSecret: String? = null,
    val pairId: String? = null,
    val pairSecret: String? = null,
    val allowLoopback: Boolean = false,
) {
    init {
        require(relayIdRegex.matches(id)) { "Invalid relay id" }
        val trimmedName = name.trim()
        require(trimmedName.isNotEmpty() && trimmedName.length <= 64 &&
            trimmedName.none { it == '\r' || it == '\n' || it == '\u0000' }) { "Invalid relay name" }
        require(isValidRelayHost(host, allowLoopback)) { "Invalid relay host" }
        require(port in 1..65535 && port != 22) { "Invalid relay port" }
        require(relayPinRegex.matches(fingerprint)) { "Invalid relay fingerprint" }
        require(relayHex32Regex.matches(gatewayId)) { "Invalid relay gatewayId" }
        require((deviceId == null) == (deviceSecret == null)) { "Incomplete relay device credentials" }
        if (deviceId != null) require(relayHex32Regex.matches(deviceId)) { "Invalid relay deviceId" }
        if (deviceSecret != null) require(relaySecretRegex.matches(deviceSecret)) { "Invalid relay deviceSecret" }
        require((pairId == null) == (pairSecret == null)) { "Incomplete relay pair credentials" }
        if (pairId != null) require(relayHex32Regex.matches(pairId)) { "Invalid relay pairId" }
        if (pairSecret != null) require(relaySecretRegex.matches(pairSecret)) { "Invalid relay pairSecret" }
    }

    fun toJson(): JSONObject = JSONObject()
        .put("id", id)
        .put("name", name)
        .put("host", host)
        .put("port", port)
        .put("fingerprint", fingerprint)
        .put("gatewayId", gatewayId)
        .apply {
            if (deviceId != null) put("deviceId", deviceId)
            if (deviceSecret != null) put("deviceSecret", deviceSecret)
            if (pairId != null) put("pairId", pairId)
            if (pairSecret != null) put("pairSecret", pairSecret)
        }

    override fun toString(): String =
        "RelayEndpoint(id=$id, name=$name, host=$host, port=$port, gatewayId=${gatewayId.take(8)}..., " +
            "hasDevice=${deviceId != null}, hasPair=${pairId != null})"

    companion object {
        private fun requireStringField(json: JSONObject, key: String): String {
            val value = json.opt(key)
            require(value is String && value.isNotEmpty()) { "Missing or invalid $key" }
            return value
        }

        private fun optionalStringField(json: JSONObject, key: String): String? {
            if (!json.has(key) || json.isNull(key)) return null
            val value = json.opt(key)
            require(value is String) { "Invalid $key" }
            return value.takeIf { it.isNotEmpty() }
        }

        fun fromJson(json: JSONObject, allowLoopback: Boolean = false): RelayEndpoint {
            val id = requireStringField(json, "id")
            val name = requireStringField(json, "name").trim()
            val rawHost = requireStringField(json, "host")
            require(rawHost == rawHost.trim()) { "Invalid relay host whitespace" }
            val host = rawHost.lowercase(Locale.US)
            val rawPort = json.opt("port")
            require(rawPort is Int || rawPort is Long) { "Invalid relay port" }
            val portLong = (rawPort as Number).toLong()
            require(portLong in 1L..65535L && portLong != 22L) { "Invalid relay port" }
            val fingerprint = requireStringField(json, "fingerprint")
            val gatewayId = requireStringField(json, "gatewayId")
            val deviceId = optionalStringField(json, "deviceId")
            val deviceSecret = optionalStringField(json, "deviceSecret")
            val pairId = optionalStringField(json, "pairId")
            val pairSecret = optionalStringField(json, "pairSecret")
            return RelayEndpoint(
                id = id,
                name = name,
                host = host,
                port = portLong.toInt(),
                fingerprint = fingerprint,
                gatewayId = gatewayId,
                deviceId = deviceId,
                deviceSecret = deviceSecret,
                pairId = pairId,
                pairSecret = pairSecret,
                allowLoopback = allowLoopback,
            )
        }
    }
}

/**
 * Conscrypt / JSSE safe double-TLS wrapper socket.
 *
 * Extends [java.net.Socket] without ever calling `super.connect(...)`, keeping the base
 * SocketImpl FileDescriptor permanently null and holding [outer] privately so both JDK 21 JSSE
 * and Android 16 Conscrypt (`ConscryptEngineSocket`) strictly layer the inner pinned TLS engine
 * over [outer]'s streams instead of extracting a raw OS FileDescriptor.
 */
internal class RelayTunnelSocket(
    private val relay: RelayEndpoint,
    private val pairing: Boolean = false,
    private val dns: Dns = Dns.SYSTEM,
    private val allowLoopback: Boolean = false,
    private val tcpSocketFactory: () -> Socket = { Socket() },
) : Socket() {
    private val stateLock = Any()
    @Volatile private var outer: SSLSocket? = null
    @Volatile private var rawTcp: Socket? = null
    @Volatile private var closed = false
    @Volatile private var connected = false
    @Volatile private var configuredSoTimeout = 0
    @Volatile private var configuredTcpNoDelay = true
    @Volatile private var configuredKeepAlive = true

    override fun connect(endpoint: SocketAddress?) {
        connect(endpoint, RELAY_DEFAULT_CONNECT_TIMEOUT_MS)
    }

    override fun connect(endpoint: SocketAddress?, timeout: Int) {
        if (closed) throw SocketException("Relay tunnel socket is closed")
        if (!isValidRelayHost(relay.host, allowLoopback)) {
            throw IOException("Disallowed relay host")
        }
        val role: String
        val subjectId: String
        val rawSecret: String
        if (pairing) {
            role = "PAIR"
            subjectId = relay.pairId ?: throw RelayAuthException("missing_credentials", "Missing relay pairId")
            rawSecret = relay.pairSecret ?: throw RelayAuthException("missing_credentials", "Missing relay pairSecret")
        } else {
            role = "DEVICE"
            subjectId = relay.deviceId ?: throw RelayAuthException("missing_credentials", "Missing relay deviceId")
            rawSecret = relay.deviceSecret ?: throw RelayAuthException("missing_credentials", "Missing relay deviceSecret")
        }

        val rawAddresses = try {
            dns.lookup(relay.host)
        } catch (error: UnknownHostException) {
            throw error
        } catch (error: Exception) {
            throw UnknownHostException(relay.host).apply { initCause(error) }
        }
        if (rawAddresses.isEmpty()) throw UnknownHostException(relay.host)
        val addresses = rawAddresses.filter { isAllowedResolvedRelayAddress(it, allowLoopback) }
        if (addresses.isEmpty()) throw IOException("Relay host resolved to disallowed address")

        val connectTimeout = if (timeout > 0) timeout else RELAY_DEFAULT_CONNECT_TIMEOUT_MS
        val tcp = connectTcp(addresses, connectTimeout)
        var ssl: SSLSocket? = null
        try {
            val sslContext = pinnedOuterSslContext(relay.fingerprint)
            ssl = sslContext.socketFactory.createSocket(tcp, relay.host, relay.port, true) as SSLSocket
            synchronized(stateLock) {
                if (closed) {
                    runCatching { ssl.close() }
                    runCatching { tcp.close() }
                    throw SocketException("Relay tunnel socket closed during connect")
                }
                outer = ssl
            }

            configureOuterTls(ssl, relay.host)
            ssl.soTimeout = RELAY_HANDSHAKE_READ_TIMEOUT_MS
            ssl.startHandshake()
            verifyNegotiatedAlpn(ssl)

            val input = ssl.inputStream
            val output = ssl.outputStream

            // Step 1: Receive server nonce banner (5s read timeout, unbuffered byte-by-byte read).
            val banner = readAsciiLine(input)
            if (banner.startsWith("AR1 ERR ")) {
                throw RelayAuthException(banner.removePrefix("AR1 ERR ").trim())
            }
            val bannerParts = banner.split(' ')
            if (bannerParts.size != 3 || bannerParts[0] != "AR1" || bannerParts[1] != "NONCE" ||
                !relayPinRegex.matches(bannerParts[2])
            ) {
                throw IOException("Invalid relay nonce banner")
            }
            val nonceHex = bannerParts[2]

            // Step 2: Send authenticated AR1 DEVICE/PAIR request (never send inner TLS bytes yet).
            val derivedKey = deriveRelayKey(rawSecret)
            val macHex = computeRelayMacHex(
                derivedKey = derivedKey,
                role = role,
                gatewayId = relay.gatewayId,
                subjectId = subjectId,
                nonce64hex = nonceHex,
                relayFingerprint = relay.fingerprint,
            )
            val authLine = "AR1 $role ${relay.gatewayId} $subjectId $macHex\n"
            output.write(authLine.toByteArray(Charsets.US_ASCII))
            output.flush()

            // Step 3: Wait for exact AR1 OK STREAM\n before allowing inner TLS bytes.
            ssl.soTimeout = RELAY_RENDEZVOUS_READ_TIMEOUT_MS
            val reply = readAsciiLine(input)
            if (reply.startsWith("AR1 ERR ")) {
                throw RelayAuthException(reply.removePrefix("AR1 ERR ").trim())
            }
            if (reply != "AR1 OK STREAM") {
                throw IOException("Unexpected relay handshake reply")
            }

            synchronized(stateLock) {
                if (closed) {
                    runCatching { ssl.close() }
                    runCatching { tcp.close() }
                    throw SocketException("Relay tunnel socket closed after handshake")
                }
                ssl.soTimeout = configuredSoTimeout
                ssl.tcpNoDelay = configuredTcpNoDelay
                ssl.keepAlive = configuredKeepAlive
                connected = true
            }
        } catch (error: Throwable) {
            synchronized(stateLock) {
                if (outer === ssl) outer = null
                if (rawTcp === tcp) rawTcp = null
                connected = false
            }
            runCatching { ssl?.close() }
            runCatching { tcp.close() }
            when (error) {
                is IOException -> throw error
                else -> throw IOException("Relay tunnel setup failed", error)
            }
        }
    }

    private fun connectTcp(addresses: List<InetAddress>, timeoutMs: Int): Socket {
        val ordered = interleaveRelayAddresses(addresses)
        val deadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(timeoutMs.toLong())
        val perAttemptCapMs = (timeoutMs / 2).coerceIn(2_500, 5_000)
        var lastError: IOException? = null
        for ((index, address) in ordered.withIndex()) {
            val remainingMs = TimeUnit.NANOSECONDS.toMillis(deadlineNs - System.nanoTime())
            if (remainingMs <= 0L) {
                throw lastError ?: SocketTimeoutException("Relay TCP connect timed out")
            }
            val isLast = index == ordered.lastIndex
            val candidateTimeoutMs = if (ordered.size > 1 && !isLast) {
                minOf(remainingMs, perAttemptCapMs.toLong()).toInt().coerceAtLeast(1)
            } else {
                remainingMs.coerceAtMost(Int.MAX_VALUE.toLong()).toInt().coerceAtLeast(1)
            }
            val candidate = tcpSocketFactory()
            synchronized(stateLock) {
                if (closed) {
                    runCatching { candidate.close() }
                    throw SocketException("Relay tunnel socket is closed")
                }
                rawTcp = candidate
            }
            try {
                candidate.tcpNoDelay = true
                candidate.keepAlive = true
                candidate.soTimeout = RELAY_HANDSHAKE_READ_TIMEOUT_MS
                candidate.connect(InetSocketAddress(address, relay.port), candidateTimeoutMs)
                return candidate
            } catch (error: IOException) {
                synchronized(stateLock) {
                    if (rawTcp === candidate) rawTcp = null
                }
                runCatching { candidate.close() }
                lastError = error
                if (closed) throw SocketException("Relay tunnel socket closed")
            }
        }
        throw lastError ?: IOException("Unable to connect to relay")
    }

    private fun configureOuterTls(ssl: SSLSocket, host: String) {
        val supported = ssl.supportedProtocols.toSet()
        val enabled = listOf("TLSv1.3", "TLSv1.2").filter { it in supported }
        if (enabled.isEmpty()) throw IOException("Outer TLS 1.2+ not supported")
        ssl.enabledProtocols = enabled.toTypedArray()

        val params = ssl.sslParameters
        setApplicationProtocolsCompat(params, arrayOf(RELAY_ALPN))
        if (!isIpLiteral(host)) {
            runCatching { params.serverNames = listOf(SNIHostName(host)) }
        }
        ssl.sslParameters = params
    }

    private fun verifyNegotiatedAlpn(ssl: SSLSocket) {
        verifyRelayNegotiatedAlpn(getApplicationProtocolCompat(ssl))
    }

    private fun readAsciiLine(input: InputStream): String {
        val out = ByteArrayOutputStream(96)
        while (true) {
            val byte = input.read()
            if (byte < 0) throw EOFException("Relay closed stream during handshake")
            if (byte == '\n'.code) {
                return out.toByteArray().toString(Charsets.US_ASCII)
            }
            if (byte == '\r'.code || byte < 0x20 || byte > 0x7e) {
                throw IOException("Invalid control byte in relay handshake")
            }
            if (out.size() >= RELAY_MAX_LINE_BYTES - 1) {
                throw IOException("Relay handshake line exceeds limit")
            }
            out.write(byte)
        }
    }

    override fun getInputStream(): InputStream =
        outer?.inputStream ?: throw SocketException("Relay tunnel is not connected")

    override fun getOutputStream(): OutputStream =
        outer?.outputStream ?: throw SocketException("Relay tunnel is not connected")

    override fun close() {
        val toCloseOuter: SSLSocket?
        val toCloseTcp: Socket?
        synchronized(stateLock) {
            if (closed) return
            closed = true
            connected = false
            toCloseOuter = outer
            toCloseTcp = rawTcp
            outer = null
            rawTcp = null
        }
        runCatching { toCloseTcp?.close() }
        runCatching { toCloseOuter?.close() }
    }

    override fun setSoTimeout(timeout: Int) {
        synchronized(stateLock) {
            configuredSoTimeout = timeout
            if (connected) outer?.soTimeout = timeout
        }
    }

    override fun getSoTimeout(): Int =
        if (connected) outer?.soTimeout ?: configuredSoTimeout else configuredSoTimeout

    override fun setTcpNoDelay(on: Boolean) {
        synchronized(stateLock) {
            configuredTcpNoDelay = on
            if (connected) outer?.tcpNoDelay = on
        }
    }

    override fun getTcpNoDelay(): Boolean =
        if (connected) outer?.tcpNoDelay ?: configuredTcpNoDelay else configuredTcpNoDelay

    override fun setKeepAlive(on: Boolean) {
        synchronized(stateLock) {
            configuredKeepAlive = on
            if (connected) outer?.keepAlive = on
        }
    }

    override fun getKeepAlive(): Boolean =
        if (connected) outer?.keepAlive ?: configuredKeepAlive else configuredKeepAlive

    override fun isConnected(): Boolean = connected && outer?.isConnected == true && !isClosed

    override fun isClosed(): Boolean = closed || outer?.isClosed == true

    override fun isBound(): Boolean = outer?.isBound == true

    override fun isInputShutdown(): Boolean = outer?.isInputShutdown ?: closed

    override fun isOutputShutdown(): Boolean = outer?.isOutputShutdown ?: closed

    override fun shutdownInput() {
        try {
            outer?.shutdownInput()
        } catch (_: UnsupportedOperationException) {
            // SSLSocket does not support half-close on JSSE/Conscrypt.
        }
    }

    override fun shutdownOutput() {
        try {
            outer?.shutdownOutput()
        } catch (_: UnsupportedOperationException) {
            // SSLSocket does not support half-close on JSSE/Conscrypt.
        }
    }

    override fun getInetAddress(): InetAddress? = outer?.inetAddress

    override fun getLocalAddress(): InetAddress = outer?.localAddress ?: InetAddress.getLoopbackAddress()

    override fun getPort(): Int = outer?.port ?: relay.port

    override fun getLocalPort(): Int = outer?.localPort ?: -1

    override fun getRemoteSocketAddress(): SocketAddress? = outer?.remoteSocketAddress

    override fun getLocalSocketAddress(): SocketAddress? = outer?.localSocketAddress

    override fun setSendBufferSize(size: Int) {
        outer?.sendBufferSize = size
    }

    override fun getSendBufferSize(): Int = outer?.sendBufferSize ?: 0

    override fun setReceiveBufferSize(size: Int) {
        outer?.receiveBufferSize = size
    }

    override fun getReceiveBufferSize(): Int = outer?.receiveBufferSize ?: 0

    companion object {
        private const val MAX_OUTER_SSL_CONTEXT_CACHE = 16
        private val outerSslContextLock = Any()
        private val outerSslContexts = object : LinkedHashMap<String, SSLContext>(
            MAX_OUTER_SSL_CONTEXT_CACHE + 1,
            0.75f,
            true,
        ) {
            override fun removeEldestEntry(eldest: MutableMap.MutableEntry<String, SSLContext>?): Boolean =
                size > MAX_OUTER_SSL_CONTEXT_CACHE
        }

        internal fun pinnedOuterSslContext(fingerprint: String): SSLContext = synchronized(outerSslContextLock) {
            outerSslContexts[fingerprint]?.let { return it }
            val created = buildPinnedOuterSslContext(fingerprint)
            outerSslContexts[fingerprint] = created
            created
        }

        internal fun clearOuterSslContextCacheForTest() = synchronized(outerSslContextLock) {
            outerSslContexts.clear()
        }

        private fun buildPinnedOuterSslContext(fingerprint: String): SSLContext {
            val expected = fingerprint.chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            val trust = object : X509TrustManager {
                override fun getAcceptedIssuers(): Array<X509Certificate> = emptyArray()

                override fun checkClientTrusted(chain: Array<X509Certificate>, authType: String) {
                    throw CertificateException("Client certificates are not used")
                }

                override fun checkServerTrusted(chain: Array<X509Certificate>, authType: String) {
                    val leaf = chain.firstOrNull() ?: throw RelayPinMismatchException("Missing relay server certificate")
                    val actual = MessageDigest.getInstance("SHA-256").digest(leaf.encoded)
                    if (!MessageDigest.isEqual(expected, actual)) throw RelayPinMismatchException()
                    leaf.checkValidity()
                }
            }
            return SSLContext.getInstance("TLS").apply { init(null, arrayOf(trust), null) }
        }

        private val setApplicationProtocolsMethod = runCatching {
            SSLParameters::class.java.getMethod("setApplicationProtocols", Array<String>::class.java)
        }.getOrNull()

        private val getApplicationProtocolMethod = runCatching {
            SSLSocket::class.java.getMethod("getApplicationProtocol")
        }.getOrNull()

        private fun setApplicationProtocolsCompat(params: SSLParameters, protocols: Array<String>) {
            runCatching { setApplicationProtocolsMethod?.invoke(params, protocols) }
        }

        private fun getApplicationProtocolCompat(ssl: SSLSocket): String? =
            runCatching { getApplicationProtocolMethod?.invoke(ssl) as? String }.getOrNull()
    }
}

internal class RelayTunnelSocketFactory(
    val relay: RelayEndpoint,
    val pairing: Boolean = false,
    private val dns: Dns = Dns.SYSTEM,
    val allowLoopback: Boolean = relay.allowLoopback,
) : SocketFactory() {

    override fun createSocket(): Socket = RelayTunnelSocket(relay, pairing, dns, allowLoopback)

    override fun createSocket(host: String, port: Int): Socket =
        RelayTunnelSocket(relay, pairing, dns, allowLoopback).apply {
            connect(InetSocketAddress.createUnresolved(relay.host, relay.port), RELAY_DEFAULT_CONNECT_TIMEOUT_MS)
        }

    override fun createSocket(host: String, port: Int, localHost: InetAddress, localPort: Int): Socket =
        createSocket(host, port)

    override fun createSocket(host: InetAddress, port: Int): Socket =
        RelayTunnelSocket(relay, pairing, dns, allowLoopback).apply {
            connect(InetSocketAddress.createUnresolved(relay.host, relay.port), RELAY_DEFAULT_CONNECT_TIMEOUT_MS)
        }

    override fun createSocket(address: InetAddress, port: Int, localAddress: InetAddress, localPort: Int): Socket =
        createSocket(address, port)

    override fun equals(other: Any?): Boolean {
        if (this === other) return true
        if (other !is RelayTunnelSocketFactory) return false
        return relay == other.relay && pairing == other.pairing && dns == other.dns &&
            allowLoopback == other.allowLoopback
    }

    override fun hashCode(): Int {
        var result = relay.hashCode()
        result = 31 * result + pairing.hashCode()
        result = 31 * result + dns.hashCode()
        result = 31 * result + allowLoopback.hashCode()
        return result
    }
}
