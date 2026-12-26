package local.deskduo.app;

import org.junit.Test;
import static org.junit.Assert.assertEquals;

public class NavigationRouteTest {
    @Test public void allowsOnlyConfiguredLocalOrigins() {
        String[] origins = { "https://localhost/", "http://localhost:8100" };
        assertEquals(NavigationRoute.LOCAL, NavigationRoute.resolve("https://LOCALHOST:443/path?q=1", origins));
        assertEquals(NavigationRoute.LOCAL, NavigationRoute.resolve("http://localhost:8100/", origins));
        for (String url : new String[] { "https://localhost:8100", "http://localhost", "https://localhost.example",
                "https://localhost@example.com", "http://example.com" }) {
            assertEquals(url, NavigationRoute.EXTERNAL, NavigationRoute.resolve(url, origins));
        }
    }

    @Test public void blocksNonWebAndMalformedLinks() {
        for (String url : new String[] { "file:///D:/repo/a.ts", "conversation://abc", "content://a",
                "javascript:void(0)", "about:blank", "unknown://test", "https://", "//example.com" }) {
            assertEquals(url, NavigationRoute.BLOCK, NavigationRoute.resolve(url, "https://localhost", null));
        }
    }
}
