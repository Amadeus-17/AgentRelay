// Abstract transport contract for AgentRelay Desktop Workbench (WebView2 IPC + HTTP preview + mockable for tests).

import '../models/workbench_models.dart';
import 'workbench_bridge_stub.dart' if (dart.library.js_interop) 'workbench_bridge_web.dart' as impl;

// Only exposed by the local WebView2 host. Network clients have no storage endpoint.
abstract interface class EventStorageBridge {
  Future<Map<String, dynamic>> eventStorage(EventStorageAction action, {int days = 0, bool picked = false});
}

enum EventStorageAction { status, choose, inspect, save }

// The privileged pairing channel is intentionally absent from the HTTP client.
enum PairingAction { offer, status, cancel, revoke }

enum RelayAction { list, add, save, toggle, verify, test, remove }
abstract interface class RelayBridge {
  Future<Map<String, dynamic>> relay(RelayAction action, [Map<String, dynamic> payload = const {}]);
}

enum NetworkAction { read, validate, apply, probe, device }

abstract interface class NetworkBridge {
  Future<Map<String,dynamic>> network(NetworkAction action, {Map<String,dynamic> payload = const {}});
}

abstract interface class DesktopGatewayBridge {
  Future<Map<String,dynamic>> pairing(PairingAction action, {String? id});
  Future<void> setWindowDark(bool dark);
}

abstract class WorkbenchBridge {
  String get mode; // 'webview2' | 'http' | 'mock'
  bool get isDocumentHidden;

  Future<HostInfoPayload> getHostInfo();
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false});
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  });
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
  });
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
  });
  Future<WorkbenchLogs> getLogs({int limit = 200});

  Future<AppsDiscoveryPayload> scanApps({bool force = false});
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  });
  Future<AppBrowseResponse> browseAppPath({required String app, String? currentPath});
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request);
  Future<AppActionResponse> resetAppAuto({required String app});
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  });
  Future<AppActionResponse> openClaudeDialog();

  Future<AppActionResponse> startGateway();
  Future<AppActionResponse> stopGateway();
  Future<AppActionResponse> openManager();
  Future<AppActionResponse> openLogsFolder();
  Future<AppActionResponse> openPhonePreview();
  Future<AppActionResponse> copyText(String text);
  Future<AppActionResponse> openExternal(String url);

  void Function() subscribe(void Function(HostPushEvent event) listener);
  void setStreamActive(bool active);
  String readLocalSetting(String key);
  void writeLocalSetting(String key, String value);
  void dismissBootShell();
  void dispose();
}

WorkbenchBridge createWorkbenchBridge() => impl.createPlatformBridge();
