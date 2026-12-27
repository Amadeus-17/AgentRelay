package local.deskduo.app

import org.junit.Assert.*
import org.junit.Test

class ComputerPageTest {
    @Test fun preservesPathQueryAndFragmentWithoutSharingTheOrigin() {
        val url = "http://127.0.0.1:8080/report?index=1#server/alpha"
        val page = ComputerPage(url)
        assertEquals("http://127.0.0.1:8080", page.origin)
        assertTrue(page.entry.endsWith("/report?index=1#server/alpha"))
        assertEquals("/report?index=1", page.resource(page.entry, "GET"))
        assertEquals("/app.js", page.resource(page.entry.substringBefore("/report") + "/app.js", "GET"))
        assertNull(page.resource(ComputerPage(url).entry, "GET"))
        assertNull(page.resource(page.entry, "POST"))
        assertNull(page.resource(url, "GET"))
        assertNull(page.resource("file:///cache", "GET"))
        assertNull(page.resource("https://example.com/", "GET"))
    }

    @Test fun requiresExplicitLoopbackAndPort() {
        for (bad in listOf("http://localhost:22/", "http://user@localhost:8080/", "file:///etc/hosts",
            "http://localhost.example:8080", "http://127.1:8080/", "http://localhost/")) {
            assertThrows(IllegalArgumentException::class.java) { ComputerPage(bad) }
        }
        assertEquals("https://[::1]:8443", ComputerPage("https://[::1]:8443/").origin)
    }
}
