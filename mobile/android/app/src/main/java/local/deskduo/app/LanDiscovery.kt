package local.deskduo.app

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import androidx.annotation.RequiresApi
import java.util.Collections
import java.util.Locale
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executor
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

internal const val AGENTRELAY_MDNS_SERVICE_TYPE = "_agentrelay._tcp."

private val sha256Fingerprint = Regex("[0-9a-f]{64}")

internal fun parseDiscoveredLanUrl(
    serviceName: String,
    txtFp: String?,
    host: String?,
    port: Int,
    expectedFingerprint: String?,
): String? {
    if (expectedFingerprint == null || !sha256Fingerprint.matches(expectedFingerprint)) return null
    val normalizedTxt = txtFp?.trim()?.lowercase(Locale.ROOT)
    val matchesTxt = normalizedTxt != null &&
        normalizedTxt.length >= 12 &&
        expectedFingerprint.startsWith(normalizedTxt)
    val expectedName = "agentrelay-" + expectedFingerprint.take(12)
    val loweredServiceName = serviceName.lowercase(Locale.ROOT)
    val matchesName = loweredServiceName == expectedName || loweredServiceName.startsWith("$expectedName ")
    if (!matchesTxt && !matchesName) return null
    if (host == null || !isPrivateIp(host) || port !in 1..65535) return null
    return "https://$host:$port"
}

/**
 * Bounded, battery-safe mDNS/NSD discovery helper for finding the paired AgentRelay desktop
 * on local Wi-Fi without Tailscale. Discovery only announces candidate private IPv4 origins;
 * authenticity is still strictly enforced by leaf-certificate SHA-256 pinning during TLS handshake.
 */
internal class LanDiscovery(private val appContext: Context) {
    fun discoverMatchingUrls(expectedFingerprint: String, timeoutMs: Long = 2_400L): List<String> {
        if (!sha256Fingerprint.matches(expectedFingerprint) || timeoutMs <= 0L) return emptyList()

        val multicastLock = runCatching {
            appContext.getSystemService(WifiManager::class.java)
                ?.createMulticastLock("AgentRelay-LanDiscovery")
                ?.apply {
                    setReferenceCounted(false)
                    acquire()
                }
        }.getOrNull()

        val matchedUrls = Collections.synchronizedSet(LinkedHashSet<String>())
        val finished = AtomicBoolean(false)
        val stoppedByFramework = AtomicBoolean(false)
        var discoveryRegistered = false
        val foundLatch = CountDownLatch(1)
        val fpPrefix = expectedFingerprint.take(12)
        val registeredCallbacks: MutableSet<NsdManager.ServiceInfoCallback>? =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
                Collections.synchronizedSet(LinkedHashSet())
            } else {
                null
            }

        val nsdManager = try {
            appContext.getSystemService(NsdManager::class.java)
        } catch (_: Throwable) {
            null
        }
        if (nsdManager == null) {
            runCatching {
                if (multicastLock?.isHeld == true) multicastLock.release()
            }
            return emptyList()
        }

        fun onUrlsFound(urls: List<String>) {
            if (urls.isEmpty()) return
            synchronized(matchedUrls) {
                matchedUrls.addAll(urls)
            }
            foundLatch.countDown()
        }

        val discoveryListener = object : NsdManager.DiscoveryListener {
            override fun onStartDiscoveryFailed(serviceType: String?, errorCode: Int) {
                stoppedByFramework.set(true)
                foundLatch.countDown()
            }

            override fun onStopDiscoveryFailed(serviceType: String?, errorCode: Int) = Unit

            override fun onDiscoveryStarted(serviceType: String?) = Unit

            override fun onDiscoveryStopped(serviceType: String?) {
                stoppedByFramework.set(true)
            }

            override fun onServiceFound(serviceInfo: NsdServiceInfo?) {
                if (serviceInfo == null || finished.get()) return
                val nameLower = serviceInfo.serviceName.orEmpty().lowercase(Locale.ROOT)
                if (nameLower.startsWith("agentrelay-") && !nameLower.contains(fpPrefix)) {
                    return
                }
                val handledModern = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE &&
                    registeredCallbacks != null
                ) {
                    resolveModern(
                        nsdManager = nsdManager,
                        serviceInfo = serviceInfo,
                        expectedFingerprint = expectedFingerprint,
                        finished = finished,
                        registeredCallbacks = registeredCallbacks,
                        onUrlsFound = ::onUrlsFound,
                    )
                } else {
                    false
                }
                if (!handledModern) {
                    resolveLegacy(
                        nsdManager = nsdManager,
                        serviceInfo = serviceInfo,
                        expectedFingerprint = expectedFingerprint,
                        finished = finished,
                        onUrlsFound = ::onUrlsFound,
                    )
                }
            }

            override fun onServiceLost(serviceInfo: NsdServiceInfo?) = Unit
        }

        try {
            nsdManager.discoverServices(
                AGENTRELAY_MDNS_SERVICE_TYPE,
                NsdManager.PROTOCOL_DNS_SD,
                discoveryListener,
            )
            discoveryRegistered = true
            foundLatch.await(timeoutMs, TimeUnit.MILLISECONDS)
        } catch (_: InterruptedException) {
            Thread.currentThread().interrupt()
        } catch (_: SecurityException) {
            // Permission or platform restriction; fall back cleanly.
        } catch (_: IllegalArgumentException) {
            // Listener registration rejected; fall back cleanly.
        } catch (_: IllegalStateException) {
            // NSD service unavailable; fall back cleanly.
        } catch (_: RuntimeException) {
            // Guard against vendor NSD framework quirks.
        } finally {
            finished.set(true)
            if (discoveryRegistered && !stoppedByFramework.get()) {
                runCatching { nsdManager.stopServiceDiscovery(discoveryListener) }
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && registeredCallbacks != null) {
                cleanupModernCallbacks(nsdManager, registeredCallbacks)
            }
            runCatching {
                if (multicastLock?.isHeld == true) {
                    multicastLock.release()
                }
            }
        }

        return synchronized(matchedUrls) { matchedUrls.toList() }
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun resolveModern(
        nsdManager: NsdManager,
        serviceInfo: NsdServiceInfo,
        expectedFingerprint: String,
        finished: AtomicBoolean,
        registeredCallbacks: MutableSet<NsdManager.ServiceInfoCallback>,
        onUrlsFound: (List<String>) -> Unit,
    ): Boolean {
        if (finished.get()) return true
        val callback = object : NsdManager.ServiceInfoCallback {
            override fun onServiceInfoCallbackRegistrationFailed(errorCode: Int) {
                registeredCallbacks.remove(this)
            }

            override fun onServiceUpdated(updatedInfo: NsdServiceInfo) {
                val txtFp = runCatching { updatedInfo.attributes["fp"]?.toString(Charsets.UTF_8) }.getOrNull()
                val urls = updatedInfo.hostAddresses
                    .mapNotNull { it.hostAddress }
                    .mapNotNull { hostAddr ->
                        parseDiscoveredLanUrl(
                            serviceName = updatedInfo.serviceName.orEmpty(),
                            txtFp = txtFp,
                            host = hostAddr,
                            port = updatedInfo.port,
                            expectedFingerprint = expectedFingerprint,
                        )
                    }
                if (urls.isNotEmpty()) {
                    if (registeredCallbacks.remove(this)) {
                        runCatching { nsdManager.unregisterServiceInfoCallback(this) }
                    }
                    onUrlsFound(urls)
                }
            }

            override fun onServiceLost() = Unit

            override fun onServiceInfoCallbackUnregistered() {
                registeredCallbacks.remove(this)
            }
        }
        return try {
            registeredCallbacks.add(callback)
            if (finished.get()) {
                registeredCallbacks.remove(callback)
                return true
            }
            nsdManager.registerServiceInfoCallback(serviceInfo, Executor { it.run() }, callback)
            if (finished.get() && registeredCallbacks.remove(callback)) {
                runCatching { nsdManager.unregisterServiceInfoCallback(callback) }
            }
            true
        } catch (_: Throwable) {
            registeredCallbacks.remove(callback)
            false
        }
    }

    @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
    private fun cleanupModernCallbacks(
        nsdManager: NsdManager,
        registeredCallbacks: MutableSet<NsdManager.ServiceInfoCallback>,
    ) {
        val snapshot = synchronized(registeredCallbacks) {
            registeredCallbacks.toList().also { registeredCallbacks.clear() }
        }
        for (callback in snapshot) {
            runCatching { nsdManager.unregisterServiceInfoCallback(callback) }
        }
    }

    @Suppress("DEPRECATION")
    private fun resolveLegacy(
        nsdManager: NsdManager,
        serviceInfo: NsdServiceInfo,
        expectedFingerprint: String,
        finished: AtomicBoolean,
        onUrlsFound: (List<String>) -> Unit,
    ) {
        if (finished.get()) return
        runCatching {
            nsdManager.resolveService(
                serviceInfo,
                object : NsdManager.ResolveListener {
                    override fun onResolveFailed(failedInfo: NsdServiceInfo?, errorCode: Int) = Unit

                    override fun onServiceResolved(resolvedInfo: NsdServiceInfo?) {
                        if (resolvedInfo == null) return
                        val txtFp = runCatching { resolvedInfo.attributes["fp"]?.toString(Charsets.UTF_8) }.getOrNull()
                        val hostAddr = resolvedInfo.host?.hostAddress
                        val url = parseDiscoveredLanUrl(
                            serviceName = resolvedInfo.serviceName.orEmpty(),
                            txtFp = txtFp,
                            host = hostAddr,
                            port = resolvedInfo.port,
                            expectedFingerprint = expectedFingerprint,
                        )
                        if (url != null) {
                            onUrlsFound(listOf(url))
                        }
                    }
                },
            )
        }
    }
}
