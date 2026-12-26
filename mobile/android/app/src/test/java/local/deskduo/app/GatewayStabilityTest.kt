package local.deskduo.app

import android.content.pm.ServiceInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

class GatewayStabilityTest {
    @Test fun formatsOnlyBoundedDropMetadata() {
        assertEquals("fg;SocketTimeoutException;120s", formatDropHeader("fg", "SocketTimeoutException", 120999L))
        assertEquals("bg;close_1008;0s", formatDropHeader("bg", "close_1008", -1L))
        assertEquals("bg;sync_timeout;9999999s", formatDropHeader("bg", "sync_timeout", Long.MAX_VALUE))
        for (reason in listOf("", "192.0.2.1", "https://example.org", "x\r\nCookie: bad", "x;y", "x".repeat(41))) {
            assertEquals("fg;unknown;0s", formatDropHeader("fg", reason, 0L))
        }
    }

    @Test fun selectsForegroundTypeByPlatform() {
        assertEquals(0, keepAliveForegroundServiceType(28))
        for (sdk in listOf(29, 33)) {
            assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC, keepAliveForegroundServiceType(sdk))
        }
        for (sdk in listOf(34, 36)) {
            assertEquals(ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING, keepAliveForegroundServiceType(sdk))
        }
    }

    @Test fun limitsHttpIdleTimeWithoutRetryingWritesOrTimingOutLiveSockets() {
        assertEquals(45L, HTTP_POOL_IDLE_SECONDS)
        assertFalse(newGatewayHttpClient().retryOnConnectionFailure)
        assertEquals(0, newGatewayWebSocketClient().callTimeoutMillis)
    }
}
