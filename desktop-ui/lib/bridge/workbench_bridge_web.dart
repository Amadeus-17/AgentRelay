// WebView2 IPC + HTTP standalone/Playwright transport using modern dart:js_interop (zero dart:html).

import 'dart:convert';
import 'dart:js_interop';

import '../models/workbench_models.dart';
import '../state/workbench_semantics.dart';
import 'workbench_bridge.dart';

@JS('window.__agentRelayNativeBridge')
external _JsNativeBridge? get _jsBridge;

extension type _JsNativeBridge(JSObject _) implements JSObject {
  external JSString getMode();
  external JSString getApiBase();
  external JSString getMockApiBase();
  external JSBoolean isDocumentHidden();
  external JSPromise<JSString> callWebView(JSString action, JSString payloadJson, JSNumber timeoutMs);
  external JSPromise<JSString> httpGet(JSString url);
  external JSPromise<JSString> httpPost(JSString url, JSString bodyJson);
  external void subscribePush(JSFunction callback);
  external void unsubscribeAll();
  external void setStreamActive(JSBoolean active);
  external JSPromise<JSString> copyClipboard(JSString text);
  external JSBoolean openWindow(JSString url);
  external JSString readStorage(JSString key);
  external void writeStorage(JSString key, JSString value);
  external void dismissBootShell();
}

WorkbenchBridge createPlatformBridge() => _WebWorkbenchBridge();

class _WebWorkbenchBridge implements WorkbenchBridge, EventStorageBridge, DesktopGatewayBridge, NetworkBridge, RelayBridge {
  _WebWorkbenchBridge() {
    final b = _jsBridge;
    if (b != null) {
      _mode = b.getMode().toDart;
      _apiBase = b.getApiBase().toDart;
      _mockApiBase = b.getMockApiBase().toDart;
      _jsPushCallback = ((JSString rawJson) {
        _handlePush(rawJson.toDart);
      }).toJS;
      b.subscribePush(_jsPushCallback!);
    }
  }

  String _mode = 'http';
  String _apiBase = '/api/desktop-workbench';
  String _mockApiBase = '/api/desktop-workbench-mock';
  JSFunction? _jsPushCallback;
  final _listeners = <void Function(HostPushEvent)>{};
  bool _disposed = false;

  bool get _isWebView => _mode == 'webview2';

  @override
  Future<Map<String, dynamic>> relay(RelayAction action, [Map<String, dynamic> payload = const {}]) async {
    if (!_isWebView || _disposed) return {'ok': false, 'error': '请在本机 Windows 工作台中管理自建中继。'};
    return _callWebView('relay.${action.name}', payload, 32000);
  }

  @override
  Future<Map<String,dynamic>> network(NetworkAction action, {Map<String,dynamic> payload = const {}}) {
    if (!_isWebView || _disposed) {
      return Future.value({'ok':false,'error':'请在本机 Windows 网关中管理连接。'});
    }
    return _callWebView('network.${action.name}', payload, 12000);
  }

  @override
  Future<void> setWindowDark(bool dark) async {
    if (!_isWebView || _disposed) return;
    try { await _callWebView('host.theme', {'dark':dark},5000); }
    catch (_) { /* Older hosts keep their native window style. */ }
  }

  @override
  Future<Map<String,dynamic>> pairing(PairingAction action, {String? id}) async {
    if (!_isWebView || _disposed) {
      return {'ok':false,'error':'请在本机 Windows 工作台管理授权。'};
    }
    final payload = switch (action) {
      PairingAction.offer => <String,dynamic>{},
      PairingAction.revoke => <String,dynamic>{'id':id},
      _ => <String,dynamic>{'offerId':id},
    };
    return _callWebView('pairing.${action.name}', payload, 12000);
  }

  @override
  Future<Map<String, dynamic>> eventStorage(EventStorageAction action, {int days = 0, bool picked = false}) {
    if (!_isWebView) {
      return Future.value({'ok': false, 'error': '请在 Windows 桌面工作台中管理事件记录。'});
    }
    final payload = action == EventStorageAction.save || action == EventStorageAction.inspect
        ? <String, dynamic>{'days': days, 'picked': picked}
        : <String, dynamic>{};
    return _callWebView('eventStorage.${action.name}', payload, action == EventStorageAction.status ? 20000 : 0);
  }

  @override
  String get mode => _mode;

  @override
  bool get isDocumentHidden => _jsBridge?.isDocumentHidden().toDart ?? false;

  void _handlePush(String rawJson) {
    if (_disposed) return;
    try {
      final decoded = jsonDecode(rawJson);
      if (decoded is Map) {
        final evt = HostPushEvent.fromJson(decoded.map((k, v) => MapEntry(k.toString(), v)));
        for (final listener in _listeners.toList()) {
          listener(evt);
        }
      }
    } catch (_) {}
  }

  Future<Map<String, dynamic>> _callWebView(
    String action, [
    Map<String, dynamic> payload = const {},
    int timeoutMs = 20000,
  ]) async {
    final b = _jsBridge;
    if (b == null) {
      return {'ok': false, 'error': '宿主桥接未初始化'};
    }
    final raw = (await b.callWebView(action.toJS, jsonEncode(payload).toJS, timeoutMs.toJS).toDart).toDart;
    final decoded = _decodeMap(raw);
    if (decoded['ok'] == false) {
      final data = decoded['data'];
      if (data is Map) {
        final merged = <String, dynamic>{
          ...data.map((k, v) => MapEntry(k.toString(), v)),
          'ok': false,
          if (decoded['error'] != null) 'error': decoded['error'],
          if (decoded['code'] != null) 'code': decoded['code'],
        };
        return merged;
      }
      return decoded;
    }
    final data = decoded['data'];
    if (data is Map) {
      return data.map((k, v) => MapEntry(k.toString(), v));
    }
    return decoded;
  }

  Future<Map<String, dynamic>> _httpGet(String url) async {
    final b = _jsBridge;
    if (b == null) return {'ok': false, 'error': 'HTTP 传输不可用'};
    final raw = (await b.httpGet(url.toJS).toDart).toDart;
    final env = _decodeMap(raw);
    if (env['ok'] == true && env['data'] is Map) {
      return (env['data'] as Map).map((k, v) => MapEntry(k.toString(), v));
    }
    if (env['data'] is Map) {
      final inner = (env['data'] as Map).map((k, v) => MapEntry(k.toString(), v));
      return {'ok': false, ...inner, if (env['error'] != null) 'error': env['error']};
    }
    return {'ok': false, 'error': env['error'] ?? '请求失败', 'status': env['status']};
  }

  Future<Map<String, dynamic>> _httpPostApi(String path, Map<String, dynamic> body) async {
    final b = _jsBridge;
    if (b == null) {
      return {'ok': false, 'uncertain': true, 'code': 'transport_unavailable', 'error': 'HTTP 传输不可用'};
    }
    final raw = (await b.httpPost('$_apiBase$path'.toJS, jsonEncode(body).toJS).toDart).toDart;
    final env = _decodeMap(raw);
    final status = env['status'] is num ? (env['status'] as num).toInt() : null;
    final data = env['data'];
    if (env['ok'] == true && data is Map) {
      return data.map((k, v) => MapEntry(k.toString(), v));
    }
    final isTransportUncertain = status == null || status == 502 || status == 503 || status == 504;
    if (data is Map) {
      final inner = data.map((k, v) => MapEntry(k.toString(), v));
      return {
        ...inner,
        'ok': false,
        if (env['error'] != null && inner['error'] == null) 'error': env['error'],
        if (isTransportUncertain && inner['uncertain'] == null) 'uncertain': true,
        if (status != null) 'status': status,
      };
    }
    return {
      'ok': false,
      'uncertain': isTransportUncertain,
      'error': env['error'] ?? '请求失败',
      if (status != null) 'status': status,
    };
  }

  Future<Map<String, dynamic>> _httpPostMock(
    String path,
    Map<String, dynamic> body,
    Map<String, dynamic> fallback,
  ) async {
    final b = _jsBridge;
    if (b == null) return fallback;
    final raw = (await b.httpPost('$_mockApiBase$path'.toJS, jsonEncode(body).toJS).toDart).toDart;
    final env = _decodeMap(raw);
    if (env['ok'] == true && env['data'] is Map) {
      return (env['data'] as Map).map((k, v) => MapEntry(k.toString(), v));
    }
    if (env['data'] is Map) {
      return (env['data'] as Map).map((k, v) => MapEntry(k.toString(), v));
    }
    final status = env['status'];
    if (status == 404 || status == 405) return fallback;
    return {...fallback, 'error': env['error'] ?? fallback['error'] ?? '请求失败'};
  }

  @override
  Future<HostInfoPayload> getHostInfo() async {
    if (_isWebView) {
      final res = await _callWebView('host.info');
      return HostInfoPayload.fromJson({
        'mode': 'webview2',
        'supportsNativeDialogs': true,
        'supportsAppLaunch': true,
        ...res,
      }, fallbackMode: 'webview2');
    }
    final res = await _httpGet('$_mockApiBase/host-info');
    if (res['ok'] != false) {
      return HostInfoPayload.fromJson({'mode': 'http', ...res}, fallbackMode: 'http');
    }
    return const HostInfoPayload(
      mode: 'http',
      gatewayOnline: true,
      managerUrl: '/deskduo',
      phonePreviewUrl: '/',
    );
  }

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async {
    final res = _isWebView
        ? await _callWebView('workbench.snapshot', {'fresh': fresh})
        : await _httpGet('$_apiBase/snapshot${fresh ? '?fresh=1' : ''}');
    if (res['ok'] == false && res['providers'] == null && res['tasks'] == null) {
      throw _BridgeException(res['error']?.toString() ?? '本机网关当前离线', code: res['code']?.toString());
    }
    return WorkbenchSnapshot.fromJson(res);
  }

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) async {
    late final Map<String, dynamic> res;
    if (_isWebView) {
      res = await _callWebView('workbench.taskDetail', {
        'agent': agent.wire,
        'id': id,
        if (scope != null && scope.isNotEmpty) 'scope': scope,
      });
    } else {
      final query = Uri(queryParameters: {
        'agent': agent.wire,
        'id': id,
        if (scope != null && scope.isNotEmpty) 'scope': scope,
      }).query;
      res = await _httpGet('$_apiBase/task?$query');
    }
    if (res['ok'] == false && res['messages'] == null) {
      throw _BridgeException(res['error']?.toString() ?? '读取任务详情失败', code: res['code']?.toString());
    }
    return WorkbenchTaskDetail.fromJson(res);
  }

  @override
  Future<WorkbenchCommandResponse> sendMessage({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    required String text,
    List<Map<String,String>> images = const [],
    String? scope,
    String? mode,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) async {
    final payload = <String, dynamic>{
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      'text': text,
      if (images.isNotEmpty) 'images': images,
      if (scope != null && scope.isNotEmpty) 'scope': scope,
      if (mode != null && mode.isNotEmpty) 'mode': mode,
      if (expectedTurnId != null && expectedTurnId.isNotEmpty) 'expectedTurnId': expectedTurnId,
      if (expectedRevision != null && expectedRevision.isNotEmpty) 'expectedRevision': expectedRevision,
      if (cliTurn != null && cliTurn.isNotEmpty) 'cliTurn': cliTurn,
      if (desktopBinding != null && desktopBinding.isNotEmpty) 'desktopBinding': desktopBinding,
      if (desktopTurn != null && desktopTurn.isNotEmpty) 'desktopTurn': desktopTurn,
    };
    final res = _isWebView
        ? await _callWebView('workbench.send', payload, 20000)
        : await _httpPostApi('/send', payload);
    final code = res['code']?.toString();
    final uncertainFallback = code == 'timeout' || code == 'operation_unknown';
    return WorkbenchCommandResponse.fromJson(res, uncertainFallback: uncertainFallback);
  }

  @override
  Future<WorkbenchCommandResponse> stopTask({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    String? scope,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) async {
    final payload = <String, dynamic>{
      'agent': agent.wire,
      'id': id,
      'opId': opId,
      if (scope != null && scope.isNotEmpty) 'scope': scope,
      if (expectedTurnId != null && expectedTurnId.isNotEmpty) 'expectedTurnId': expectedTurnId,
      if (expectedRevision != null && expectedRevision.isNotEmpty) 'expectedRevision': expectedRevision,
      if (cliTurn != null && cliTurn.isNotEmpty) 'cliTurn': cliTurn,
      if (desktopBinding != null && desktopBinding.isNotEmpty) 'desktopBinding': desktopBinding,
      if (desktopTurn != null && desktopTurn.isNotEmpty) 'desktopTurn': desktopTurn,
    };
    final res = _isWebView
        ? await _callWebView('workbench.stop', payload, 20000)
        : await _httpPostApi('/stop', payload);
    final code = res['code']?.toString();
    final uncertainFallback = code == 'timeout' || code == 'operation_unknown';
    return WorkbenchCommandResponse.fromJson(res, uncertainFallback: uncertainFallback);
  }

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async {
    final res = _isWebView
        ? await _callWebView('workbench.logs', {'limit': limit})
        : await _httpGet('$_apiBase/logs?limit=$limit');
    return WorkbenchLogs.fromJson(res);
  }

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async {
    final res = _isWebView
        ? await _callWebView('apps.scan', {'force': force}, 45000)
        : await _httpPostMock('/apps/scan', {'force': force}, {
            'ok': false,
            'scannedAt': null,
            'error': '当前为浏览器预览模式，本机应用自动发现与路径绑定请在 AgentRelay 桌面窗口中使用。',
          });
    return AppsDiscoveryPayload.fromJson(res);
  }

  @override
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) async {
    final req = <String, dynamic>{
      'app': app,
      'path': path,
      if (kind != null && kind.isNotEmpty) 'kind': kind,
      if (packageFamilyName != null && packageFamilyName.isNotEmpty) 'packageFamilyName': packageFamilyName,
      if (aumid != null && aumid.isNotEmpty) 'aumid': aumid,
      if (runtime != null && runtime.isNotEmpty) 'runtime': runtime,
    };
    final res = _isWebView
        ? await _callWebView('apps.verify', req)
        : await _httpPostMock('/apps/verify', req, {
            'ok': false,
            'verified': false,
            'error': '浏览器预览模式不支持本机文件签名校验。',
          });
    return AppVerifyResponse.fromJson(res);
  }

  @override
  Future<AppBrowseResponse> browseAppPath({required String app, String? currentPath}) async {
    final req = <String, dynamic>{
      'app': app,
      if (currentPath != null && currentPath.isNotEmpty) 'currentPath': currentPath,
    };
    final res = _isWebView
        ? await _callWebView('apps.browse', req, 0)
        : await _httpPostMock('/apps/browse', req, {
            'ok': false,
            'error': '浏览器预览模式不支持系统文件选择器，请在桌面窗口中使用。',
          });
    return AppBrowseResponse.fromJson(res);
  }

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async {
    final res = _isWebView
        ? await _callWebView('apps.saveBinding', request)
        : await _httpPostMock('/apps/save-binding', request, {
            'ok': false,
            'error': '浏览器预览模式不支持写入本机绑定配置。',
          });
    return AppSaveBindingResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async {
    final res = _isWebView
        ? await _callWebView('apps.resetAuto', {'app': app})
        : await _httpPostMock('/apps/reset-auto', {'app': app}, {
            'ok': false,
            'error': '浏览器预览模式不支持重置本机绑定配置。',
          });
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async {
    final req = <String, dynamic>{
      'app': app,
      if (taskId != null && taskId.isNotEmpty) 'taskId': taskId,
      if (workspace != null && workspace.isNotEmpty) 'workspace': workspace,
      if (scope != null && scope.isNotEmpty) 'scope': scope,
    };
    final res = _isWebView
        ? await _callWebView('apps.launch', req)
        : await _httpPostMock('/apps/launch', req, {
            'ok': false,
            'error': '当前处于浏览器预览模式，请手动切换回对应的桌面软件处理。',
          });
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> openClaudeDialog() async {
    final res = _isWebView
        ? await _callWebView('apps.openClaudeDialog', const {}, 0)
        : await _httpPostMock('/apps/open-claude-dialog', const {}, {
            'ok': false,
            'error': '请在 AgentRelay Windows 托盘或桌面窗口中打开 Claude 环境设置。',
          });
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> startGateway() async {
    final res = _isWebView
        ? await _callWebView('gateway.start', const {}, 30000)
        : await _httpPostMock('/gateway/start', const {}, {'ok': false, 'error': '请通过 Windows 托盘菜单启动网关。'});
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> stopGateway() async {
    final res = _isWebView
        ? await _callWebView('gateway.stop', const {}, 25000)
        : await _httpPostMock('/gateway/stop', const {}, {'ok': false, 'error': '请通过 Windows 托盘菜单停止网关。'});
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> openManager() async {
    if (_isWebView) {
      return AppActionResponse.fromJson(await _callWebView('gateway.openManager'));
    }
    final mock = await _httpPostMock('/gateway/open-manager', const {}, {'ok': false, 'code': 'FALLBACK'});
    if (mock['ok'] == true) return AppActionResponse.fromJson(mock);
    final opened = _jsBridge?.openWindow('/deskduo'.toJS).toDart ?? false;
    return AppActionResponse(ok: opened, message: opened ? '已在新窗口打开原总控台。' : null, error: opened ? null : '无法打开原总控台。');
  }

  @override
  Future<AppActionResponse> openLogsFolder() async {
    final res = _isWebView
        ? await _callWebView('gateway.openLogsFolder')
        : await _httpPostMock('/gateway/open-logs-folder', const {}, {
            'ok': false,
            'error': '浏览器预览模式无法打开本地资源管理器目录。',
          });
    return AppActionResponse.fromJson(res);
  }

  @override
  Future<AppActionResponse> openPhonePreview() async {
    if (_isWebView) {
      return AppActionResponse.fromJson(await _callWebView('gateway.openPhonePreview'));
    }
    final mock = await _httpPostMock('/gateway/open-phone-preview', const {}, {'ok': false, 'code': 'FALLBACK'});
    if (mock['ok'] == true) return AppActionResponse.fromJson(mock);
    final opened = _jsBridge?.openWindow('/'.toJS).toDart ?? false;
    return AppActionResponse(
      ok: opened,
      message: opened ? '已在新窗口打开手机网页预览。' : null,
      error: opened ? null : '无法打开手机网页预览。',
    );
  }

  @override
  Future<AppActionResponse> copyText(String text) async {
    if (_isWebView) {
      return AppActionResponse.fromJson(await _callWebView('host.copyText', {'text': text}));
    }
    final b = _jsBridge;
    if (b != null) {
      final raw = (await b.copyClipboard(text.toJS).toDart).toDart;
      final parsed = _decodeMap(raw);
      if (parsed['ok'] == true) return AppActionResponse.fromJson(parsed);
    }
    final mock = await _httpPostMock('/host/copy-text', {'text': text}, {'ok': true, 'message': '已复制到剪贴板'});
    return AppActionResponse.fromJson(mock);
  }

  @override
  Future<AppActionResponse> openExternal(String url) async {
    if (!isSafeExternalUrl(url)) {
      return const AppActionResponse(ok: false, code: 'UNSAFE_URL', error: '已拦截不安全的外部链接地址。');
    }
    if (_isWebView) {
      return AppActionResponse.fromJson(await _callWebView('host.openExternal', {'url': url}));
    }
    final mock = await _httpPostMock('/host/open-external', {'url': url}, {'ok': false, 'code': 'FALLBACK'});
    if (mock['ok'] == true) return AppActionResponse.fromJson(mock);
    final opened = _jsBridge?.openWindow(url.toJS).toDart ?? false;
    return AppActionResponse(ok: opened, error: opened ? null : '无法打开外部链接。');
  }

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) {
    _listeners.add(listener);
    return () => _listeners.remove(listener);
  }

  @override
  void setStreamActive(bool active) {
    _jsBridge?.setStreamActive(active.toJS);
  }

  @override
  String readLocalSetting(String key) => _jsBridge?.readStorage(key.toJS).toDart ?? '';

  @override
  void writeLocalSetting(String key, String value) => _jsBridge?.writeStorage(key.toJS, value.toJS);

  @override
  void dismissBootShell() => _jsBridge?.dismissBootShell();

  @override
  void dispose() {
    _disposed = true;
    _listeners.clear();
    _jsBridge?.unsubscribeAll();
  }
}

Map<String, dynamic> _decodeMap(String raw) {
  try {
    final decoded = jsonDecode(raw);
    if (decoded is Map) {
      return decoded.map((k, v) => MapEntry(k.toString(), v));
    }
  } catch (_) {}
  return {'ok': false, 'error': '无效的响应数据'};
}

class _BridgeException implements Exception {
  _BridgeException(this.message, {this.code});

  final String message;
  final String? code;

  @override
  String toString() => message;
}
