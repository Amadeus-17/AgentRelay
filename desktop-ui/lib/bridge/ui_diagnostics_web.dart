import 'dart:convert';
import 'dart:js_interop';

@JS('window.__agentRelayNativeBridge')
external _JsDiagBridge? get _diagBridge;

extension type _JsDiagBridge(JSObject _) implements JSObject {
  external void updateUiState(JSString jsonStr);
}

void publishUiDiagnosticsState(Map<String, Object?> state) {
  try {
    _diagBridge?.updateUiState(jsonEncode(state).toJS);
  } catch (_) {}
}
