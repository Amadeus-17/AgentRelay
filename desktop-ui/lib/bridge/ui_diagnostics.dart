// Read-only UI state mirror for WebView2/Playwright diagnostics (no-op on Dart VM tests).

import 'ui_diagnostics_stub.dart' if (dart.library.js_interop) 'ui_diagnostics_web.dart' as impl;

void publishUiDiagnosticsState(Map<String, Object?> state) => impl.publishUiDiagnosticsState(state);
