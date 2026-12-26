package local.deskduo.app;

import java.net.URI;
import java.net.URISyntaxException;

enum NavigationRoute {
    LOCAL, EXTERNAL, BLOCK;

    static NavigationRoute resolve(String url, String... origins) {
        URI target = parse(url);
        if (target == null || target.getHost() == null || target.getPort() > 65535 ||
                !("https".equalsIgnoreCase(target.getScheme()) || "http".equalsIgnoreCase(target.getScheme()))) {
            return BLOCK;
        }
        if ("localhost".equalsIgnoreCase(target.getHost())) {
            for (String origin : origins) {
                URI app = parse(origin);
                if (app != null && target.getScheme().equalsIgnoreCase(app.getScheme()) &&
                        target.getHost().equalsIgnoreCase(app.getHost()) && port(target) == port(app)) {
                    return LOCAL;
                }
            }
        }
        return EXTERNAL;
    }

    private static URI parse(String url) {
        if (url == null) return null;
        try {
            return new URI(url);
        } catch (URISyntaxException ignored) {
            return null;
        }
    }

    private static int port(URI uri) {
        if (uri.getPort() >= 0) return uri.getPort();
        return "https".equalsIgnoreCase(uri.getScheme()) ? 443 : 80;
    }
}
