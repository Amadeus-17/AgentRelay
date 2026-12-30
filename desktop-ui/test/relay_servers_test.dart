import 'dart:async';
import 'dart:convert';
import 'dart:io';
import 'package:flutter/material.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:agentrelay_desktop_ui/bridge/workbench_bridge.dart';
import 'package:agentrelay_desktop_ui/models/workbench_models.dart';
import 'package:agentrelay_desktop_ui/state/workbench_controller.dart';
import 'package:agentrelay_desktop_ui/theme/theme.dart';
import 'package:agentrelay_desktop_ui/views/network_settings_page.dart';
import 'package:agentrelay_desktop_ui/views/relay_servers.dart';

const _sampleGid = '0123456789abcdef0123456789abcdef';
const _sampleFp =
    'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const _sampleSecret = 'Secret_Token_For_Unit_Test_Only_1234567890A';

class _FakeRelayBridge implements RelayBridge {
  final List<Map<String, dynamic>> stored = [];
  int _seq = 0;
  Completer<Map<String, dynamic>>? pendingVerify;
  Map<String, dynamic> Function(Map<String, dynamic> item)? onVerify;
  final List<(RelayAction, Map<String, dynamic>)> calls = [];

  List<Map<String, dynamic>> _sanitized() => stored
      .map((e) => {
            'id': e['id'],
            'name': e['name'],
            'host': e['host'],
            'port': e['port'],
            'fingerprint': e['fingerprint'],
            'gatewayId': e['gatewayId'],
            'hasSecret': true,
            'enabled': e['enabled'] ?? true,
            'connected': e['connected'] ?? false,
            'statusLabel': e['statusLabel'] ?? '已保存',
            if (e['lastConnectMs'] != null) 'lastConnectMs': e['lastConnectMs'],
            if (e['lastVerifiedAt'] != null)
              'lastVerifiedAt': e['lastVerifiedAt'],
            if (e['lastVerifyRttMs'] != null)
              'lastVerifyRttMs': e['lastVerifyRttMs'],
            if (e['lastError'] != null) 'lastError': e['lastError'],
          })
      .toList();

  @override
  Future<Map<String, dynamic>> relay(RelayAction action,
      [Map<String, dynamic> payload = const {}]) async {
    calls.add((action, Map<String, dynamic>.from(payload)));
    switch (action) {
      case RelayAction.list:
        return {'ok': true, 'relayNodes': _sanitized()};
      case RelayAction.save:
      case RelayAction.add:
        final existingId = payload['id'] as String?;
        if (existingId != null && existingId.isNotEmpty) {
          final existing = stored.firstWhere((e) => e['id'] == existingId);
          final secretProvided = payload['gatewaySecret'] is String &&
              (payload['gatewaySecret'] as String).isNotEmpty;
          final connChanged = existing['host'] != payload['host'] ||
              existing['port'] != payload['port'] ||
              existing['fingerprint'] != payload['fingerprint'] ||
              existing['gatewayId'] != payload['gatewayId'] ||
              (secretProvided && existing['secret'] != payload['gatewaySecret']);
          existing['name'] = payload['name'];
          existing['host'] = payload['host'];
          existing['port'] = payload['port'];
          existing['fingerprint'] = payload['fingerprint'];
          existing['gatewayId'] = payload['gatewayId'];
          if (secretProvided) {
            existing['secret'] = payload['gatewaySecret'];
          }
          if (connChanged) {
            existing.remove('lastVerifiedAt');
            existing.remove('lastVerifyRttMs');
            existing.remove('lastConnectMs');
            existing['connected'] = false;
            existing['statusLabel'] =
                existing['enabled'] == false ? '已停用' : '已保存';
          }
          existing.remove('lastError');
          return {'ok': true, 'relayNodes': _sanitized()};
        }
        _seq++;
        final id =
            '00000000-0000-4000-8000-${_seq.toString().padLeft(12, '0')}';
        stored.add({
          'id': id,
          'name': payload['name'],
          'host': payload['host'],
          'port': payload['port'],
          'fingerprint': payload['fingerprint'],
          'gatewayId': payload['gatewayId'],
          'secret': payload['gatewaySecret'],
          'enabled': true,
          'connected': false,
          'statusLabel': '已保存',
        });
        return {'ok': true, 'relayNodes': _sanitized()};
      case RelayAction.toggle:
        final item = stored.firstWhere((e) => e['id'] == payload['id']);
        item['enabled'] = payload['enabled'] == true;
        item['statusLabel'] = item['enabled'] == true ? '已启用' : '已停用';
        return {'ok': true, 'relayNodes': _sanitized()};
      case RelayAction.remove:
        stored.removeWhere((e) => e['id'] == payload['id']);
        return {'ok': true, 'relayNodes': _sanitized()};
      case RelayAction.verify:
      case RelayAction.test:
        if (pendingVerify != null) {
          return pendingVerify!.future;
        }
        final item = stored.firstWhere((e) => e['id'] == payload['id']);
        final res = onVerify!(item);
        if (res['ok'] == true && res['result'] is Map<String, dynamic>) {
          final r = res['result'] as Map<String, dynamic>;
          final isFull = r['verificationLevel'] != 'connectivity_only' &&
              r['outerTlsVerified'] == true &&
              r['innerTlsVerified'] == true &&
              r['revocationVerified'] == true;
          if (isFull) {
            item['lastVerifiedAt'] = r['checkedAt'];
            item['lastVerifyRttMs'] = r['elapsedMs'];
            item.remove('lastError');
            item['connected'] = true;
            item['statusLabel'] = '已连接';
          }
          return {
            'ok': true,
            'relayNodes': _sanitized(),
            'result': r,
          };
        }
        item['lastError'] = res['error'];
        return {
          ...res,
          'ok': false,
          'relayNodes': _sanitized(),
        };
    }
  }
}

class _FakeLiveNetworkRelayBridge extends WorkbenchBridge
    implements NetworkBridge, RelayBridge {
  final _FakeRelayBridge relayInner = _FakeRelayBridge();
  final List<(NetworkAction, Map<String, dynamic>)> networkCalls = [];
  Map<String, dynamic> networkState = {
    'revision': 1,
    'lanEnabled': true,
    'tailscaleEnabled': true,
    'relayEnabled': false,
    'discoveryEnabled': true,
    'preferred': 'auto',
  };
  bool relayReady = false;
  int relayConnectedCount = 0;

  @override
  String get mode => 'webview2';

  @override
  bool get isDocumentHidden => false;

  @override
  Future<HostInfoPayload> getHostInfo() async => const HostInfoPayload(
        mode: 'webview2',
        gatewayOnline: true,
        gatewayRunning: true,
        supportsRelayCheck: true,
        previewMode: false,
      );

  @override
  Future<Map<String, dynamic>> network(NetworkAction action,
      {Map<String, dynamic> payload = const {}}) async {
    networkCalls.add((action, Map<String, dynamic>.from(payload)));
    if (action == NetworkAction.validate) {
      return {
        'ok': true,
        'network': Map<String, dynamic>.from(payload),
        'requiresConfirmation': false,
        'affectedDevices': 0,
      };
    }
    if (action == NetworkAction.apply) {
      networkState = {
        ...networkState,
        ...payload,
        'revision': (networkState['revision'] as int) + 1,
      };
      return {
        'ok': true,
        'network': Map<String, dynamic>.from(networkState),
        'requiresConfirmation': false,
        'affectedDevices': 0,
      };
    }
    return {
      'ok': true,
      'network': Map<String, dynamic>.from(networkState),
      'gateway': {
        'online': true,
        'passwordConfigured': true,
        'phoneLanReady': true,
        'relayReady': relayReady,
        'relayConnectedCount': relayConnectedCount,
        'lanUrls': ['https://192.168.1.5:4545'],
        'tailscaleUrls': ['https://100.64.0.1:4545'],
      },
      'relayNodes': relayInner._sanitized(),
      'devices': const [],
      'providers': const [],
      if (action == NetworkAction.probe)
        'diagnostics': {
          'lanReady': true,
          'tailscaleReady': true,
          'relayReady': relayReady,
          'discoveryActive': true,
          'checkedAt': 1767000000000,
        },
    };
  }

  @override
  Future<Map<String, dynamic>> relay(RelayAction action,
      [Map<String, dynamic> payload = const {}]) async {
    final res = await relayInner.relay(action, payload);
    relayConnectedCount =
        relayInner.stored.where((n) => n['connected'] == true).length;
    relayReady = relayConnectedCount > 0;
    return res;
  }

  @override
  Future<WorkbenchSnapshot> getSnapshot({bool fresh = false}) async =>
      const WorkbenchSnapshot(
        ok: true,
        generatedAt: '',
        gateway: WorkbenchGatewayInfo(online: true),
        providers: [],
        tasks: [],
        partial: false,
        warnings: [],
        devices: [],
      );

  @override
  Future<WorkbenchTaskDetail> getTaskDetail({
    required WorkbenchAgent agent,
    required String id,
    String? scope,
  }) =>
      throw UnimplementedError();

  @override
  Future<WorkbenchCommandResponse> sendMessage({
    required WorkbenchAgent agent,
    required String id,
    required String opId,
    required String text,
    List<Map<String, String>> images = const [],
    String? scope,
    String? mode,
    String? expectedTurnId,
    String? expectedRevision,
    String? cliTurn,
    String? desktopBinding,
    String? desktopTurn,
  }) =>
      throw UnimplementedError();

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
  }) =>
      throw UnimplementedError();

  @override
  Future<WorkbenchLogs> getLogs({int limit = 200}) async =>
      const WorkbenchLogs(ok: true, lines: []);

  @override
  Future<AppsDiscoveryPayload> scanApps({bool force = false}) async =>
      AppsDiscoveryPayload(
        ok: true,
        codex: AppBindingRecord.empty('codex', 'Codex Desktop'),
        antigravity: AppBindingRecord.empty('antigravity', 'Antigravity'),
        claude: AppBindingRecord.empty('claude', 'Claude'),
      );

  @override
  Future<AppVerifyResponse> verifyAppPath({
    required String app,
    required String path,
    String? kind,
    String? packageFamilyName,
    String? aumid,
    String? runtime,
  }) async =>
      const AppVerifyResponse(ok: false, verified: false);

  @override
  Future<AppBrowseResponse> browseAppPath({
    required String app,
    String? currentPath,
  }) async =>
      const AppBrowseResponse(ok: false, cancelled: true);

  @override
  Future<AppSaveBindingResponse> saveAppBinding(Map<String, dynamic> request) async =>
      const AppSaveBindingResponse(ok: false);

  @override
  Future<AppActionResponse> resetAppAuto({required String app}) async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> launchApp({
    required String app,
    String? taskId,
    String? workspace,
    String? scope,
  }) async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> openClaudeDialog() async =>
      const AppActionResponse(ok: false);

  @override
  Future<AppActionResponse> startGateway() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> stopGateway() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openManager() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openLogsFolder() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openPhonePreview() async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> copyText(String text) async =>
      const AppActionResponse(ok: true);

  @override
  Future<AppActionResponse> openExternal(String url) async =>
      const AppActionResponse(ok: true);

  @override
  void Function() subscribe(void Function(HostPushEvent event) listener) =>
      () {};

  @override
  void setStreamActive(bool active) {}

  @override
  String readLocalSetting(String key) => '';

  @override
  void writeLocalSetting(String key, String value) {}

  @override
  void dismissBootShell() {}

  @override
  void dispose() {}
}

Widget _wrap(Widget child) => MaterialApp(
      theme: buildLightTheme(),
      home: Scaffold(body: child),
    );

void main() {
  test('parseArRelayUri and validateRelayHost handle domain, IPv4, IPv6 and rejections', () {
    expect(validateRelayHost('relay.example.com'), isNull);
    expect(validateRelayHost('198.51.100.24'), isNull);
    expect(validateRelayHost('2001:db8::1'), isNull);
    for (final badHost in [
      '',
      '   ',
      'https://relay.example.com',
      'relay.example.com/path',
      'relay example.com',
      'relay.example.com:443',
      '[2001:db8::1]',
      'fe80::1%eth0',
      'localhost',
      'singlelabel',
      'bad.123',
      '0.0.0.0',
      '0.1.2.3',
      '127.0.0.1',
      '127.255.255.254',
      '169.254.4.3',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      '::1',
      '0:0:0:0:0:0:0:1',
      'fe80::1',
      'febf::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:192.0.2.1',
      '::ffff:c000:201',
    ]) {
      expect(validateRelayHost(badHost), isNotNull,
          reason: 'Expected validateRelayHost to reject "$badHost"');
    }

    final domainUri = parseArRelayUri(
      'arrelay://$_sampleGid:$_sampleSecret@Relay.Example.COM:443#$_sampleFp',
    );
    expect(domainUri.host, 'relay.example.com');
    expect(domainUri.port, 443);
    expect(domainUri.gatewayId, _sampleGid);
    expect(domainUri.gatewaySecret, _sampleSecret);
    expect(domainUri.fingerprint, _sampleFp);

    final v6Uri = parseArRelayUri(
      'arrelay://$_sampleGid:$_sampleSecret@[2001:db8::1]:8443?name=HK#$_sampleFp',
    );
    expect(v6Uri.host, '2001:db8::1');
    expect(v6Uri.port, 8443);
    expect(v6Uri.name, 'HK');

    expect(
      () => parseArRelayUri(
        'arrelay://$_sampleGid:$_sampleSecret@relay.example.com:22#$_sampleFp',
      ),
      throwsFormatException,
    );
    expect(
      () => parseArRelayUri(
        'https://$_sampleGid:$_sampleSecret@relay.example.com:443#$_sampleFp',
      ),
      throwsFormatException,
    );
    for (final badUriHost in [
      '127.0.0.1',
      '[::1]',
      '169.254.4.3',
      '[fe80::1]',
      '[::ffff:192.0.2.1]',
      '[::ffff:c000:201]',
      'localhost',
    ]) {
      expect(
        () => parseArRelayUri(
          'arrelay://$_sampleGid:$_sampleSecret@$badUriHost:443#$_sampleFp',
        ),
        throwsFormatException,
        reason: 'Expected parseArRelayUri to reject host $badUriHost',
      );
    }
  });

  testWidgets('validates port 22, bad hosts, fingerprint, gatewayId, and masked secret before RPC',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 960);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _FakeRelayBridge();
    await tester.pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: true)));
    await tester.pumpAndSettle();
    expect(bridge.calls.length, 1); // initial list

    // Default port is 443 and secret input is masked
    final portField =
        tester.widget<TextField>(find.byKey(const ValueKey('relay-port')));
    expect(portField.controller?.text, '443');
    final secretField =
        tester.widget<TextField>(find.byKey(const ValueKey('relay-secret')));
    expect(secretField.obscureText, isTrue);

    await tester.enterText(find.byKey(const ValueKey('relay-name')), 'SSH节点');
    await tester.enterText(
        find.byKey(const ValueKey('relay-host')), 'relay.example.com');
    await tester.enterText(find.byKey(const ValueKey('relay-port')), '22');
    await tester.enterText(
        find.byKey(const ValueKey('relay-gateway-id')), _sampleGid);
    await tester.enterText(
        find.byKey(const ValueKey('relay-fingerprint')), _sampleFp);
    await tester.enterText(
        find.byKey(const ValueKey('relay-secret')), _sampleSecret);
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();
    expect(find.textContaining('不能使用 SSH 22 端口'), findsOneWidget);
    expect(bridge.calls.length, 1);

    // Reject scheme/path/spaces in host
    await tester.enterText(find.byKey(const ValueKey('relay-port')), '443');
    await tester.enterText(
        find.byKey(const ValueKey('relay-host')), 'https://relay.example.com/x');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();
    expect(find.textContaining('不含协议、端口或路径'), findsOneWidget);
    expect(bridge.calls.length, 1);

    // Reject invalid fingerprint
    await tester.enterText(
        find.byKey(const ValueKey('relay-host')), 'relay.example.com');
    await tester.enterText(
        find.byKey(const ValueKey('relay-fingerprint')), 'not-64-hex');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('relay-notice'))).data,
      contains('64 位十六进制'),
    );
    expect(bridge.calls.length, 1);

    // Reject invalid gatewayId
    await tester.enterText(
        find.byKey(const ValueKey('relay-fingerprint')), _sampleFp);
    await tester.enterText(
        find.byKey(const ValueKey('relay-gateway-id')), 'short');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('relay-notice'))).data,
      contains('32 位十六进制'),
    );
    expect(bridge.calls.length, 1);
  });

  testWidgets(
      'quick paste fills all fields, saves domain node without showing secret, supports toggle, fail/retry double-TLS verify, reopen, remove',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1080);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _FakeRelayBridge();
    await tester.pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: false)));
    await tester.pumpAndSettle();

    // 1. One-line quick paste auto-fills host, port, gatewayId, fingerprint, secret and clears paste input
    const uri =
        'arrelay://$_sampleGid:$_sampleSecret@relay.example.com:8443#$_sampleFp';
    await tester.enterText(find.byKey(const ValueKey('relay-quick-paste')), uri);
    await tester.pumpAndSettle();

    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-quick-paste'))).controller?.text,
      isEmpty,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-host'))).controller?.text,
      'relay.example.com',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-port'))).controller?.text,
      '8443',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-gateway-id'))).controller?.text,
      _sampleGid,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-fingerprint'))).controller?.text,
      _sampleFp,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-secret'))).controller?.text,
      _sampleSecret,
    );

    // 2. Fill name and save
    await tester.enterText(find.byKey(const ValueKey('relay-name')), '测试域中继');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();

    final id = bridge.stored.single['id'] as String;
    expect(bridge.calls.last.$1, RelayAction.save);
    expect(bridge.calls.last.$2['host'], 'relay.example.com');
    expect(bridge.calls.last.$2['port'], 8443);
    expect(bridge.calls.last.$2['gatewaySecret'], _sampleSecret);

    // Secret field is cleared and NEVER re-displayed in the UI tree
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-secret'))).controller?.text,
      isEmpty,
    );
    expect(find.textContaining(_sampleSecret), findsNothing);
    expect(find.text('测试域中继'), findsOneWidget);
    expect(find.textContaining('密钥已保存'), findsOneWidget);

    // 3. Per-node enable Switch toggles node off & on
    await tester.tap(find.byKey(ValueKey('relay-toggle-$id')));
    await tester.pumpAndSettle();
    expect(bridge.calls.last.$1, RelayAction.toggle);
    expect(bridge.calls.last.$2, {'id': id, 'enabled': false});
    expect(
      tester.widget<Text>(find.byKey(ValueKey('relay-status-$id'))).data,
      '已停用',
    );

    await tester.tap(find.byKey(ValueKey('relay-toggle-$id')));
    await tester.pumpAndSettle();
    expect(bridge.calls.last.$2, {'id': id, 'enabled': true});

    // 4. Verify -> shows verifying spinner -> fails -> preserves saved node & shows 重试
    bridge.pendingVerify = Completer<Map<String, dynamic>>();
    await tester.tap(find.byKey(ValueKey('relay-verify-$id')));
    await tester.pump();
    expect(find.textContaining('正在验证'), findsOneWidget);

    bridge.pendingVerify!.complete({
      'ok': false,
      'code': 'ETIMEDOUT',
      'error': '连接超时，请检查安全组。',
      'relayNodes': bridge._sanitized(),
    });
    bridge.pendingVerify = null;
    await tester.pumpAndSettle();
    expect(find.textContaining('验证失败 · 连接超时'), findsOneWidget);
    expect(find.text('重试'), findsOneWidget);
    expect(find.text('测试域中继'), findsOneWidget);

    // 5. Retry verify -> succeeds with double-TLS + revocation + RTT ms
    final now = DateTime.now().millisecondsSinceEpoch;
    bridge.onVerify = (_) => {
          'ok': true,
          'result': {
            'elapsedMs': 42,
            'outerTlsVerified': true,
            'innerTlsVerified': true,
            'revocationVerified': true,
            'checkedAt': now,
          },
        };
    await tester.tap(find.byKey(ValueKey('relay-verify-$id')));
    await tester.pumpAndSettle();
    expect(
        find.textContaining('完整验证通过 · 双层 TLS 与吊销校验通过 · 总耗时 42 ms'),
        findsOneWidget);
    expect(find.textContaining('往返'), findsNothing);

    // 6. Close and reopen restores node + last verified total duration without showing secret
    await tester.pumpWidget(_wrap(const SizedBox.shrink()));
    await tester.pumpAndSettle();
    await tester.pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: false)));
    await tester.pumpAndSettle();
    expect(find.text('测试域中继'), findsOneWidget);
    expect(find.textContaining('完整验证总耗时 42 ms（'), findsOneWidget);
    expect(find.textContaining('往返'), findsNothing);
    expect(find.textContaining(_sampleSecret), findsNothing);

    // 7. Remove node
    await tester.tap(find.byKey(ValueKey('relay-remove-$id')));
    await tester.pumpAndSettle();
    expect(find.text('测试域中继'), findsNothing);
    expect(bridge.stored, isEmpty);
  });

  testWidgets('NetworkSettingsPage supports 自建中继 toggle, 自建中继优先 chip, and live RelayCheckPanel',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1400);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _FakeLiveNetworkRelayBridge();
    final controller = WorkbenchController(bridge: bridge);

    await tester.pumpWidget(_wrap(NetworkSettingsPage(controller: controller)));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('network-relayEnabled')), findsOneWidget);
    expect(find.byKey(const ValueKey('network-preferred-relay')), findsOneWidget);
    expect(find.text('自建中继'), findsOneWidget);
    expect(find.text('自建中继优先'), findsOneWidget);

    // Enable relay and select 自建中继优先
    await tester.tap(find.byKey(const ValueKey('network-relayEnabled')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('network-preferred-relay')));
    await tester.pumpAndSettle();
    await tester.tap(find.byKey(const ValueKey('network-save')));
    await tester.pumpAndSettle();

    final applyCall = bridge.networkCalls
        .lastWhere((call) => call.$1 == NetworkAction.apply);
    expect(applyCall.$2['relayEnabled'], isTrue);
    expect(applyCall.$2['preferred'], 'relay');

    // Live RelayCheckPanel inside NetworkSettingsPage saves directly through gateway bridge
    const uri =
        'arrelay://$_sampleGid:$_sampleSecret@198.51.100.30:443?name=LiveHK#$_sampleFp';
    await tester.ensureVisible(find.byKey(const ValueKey('relay-quick-paste')));
    await tester.enterText(find.byKey(const ValueKey('relay-quick-paste')), uri);
    await tester.pumpAndSettle();
    await tester.ensureVisible(find.byKey(const ValueKey('relay-add')));
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();

    expect(bridge.relayInner.stored.length, 1);
    expect(bridge.relayInner.stored.single['name'], 'LiveHK');
    expect(find.text('LiveHK'), findsOneWidget);

    await tester.pumpWidget(const SizedBox.shrink());
    controller.dispose();
  });

  testWidgets(
      'in-place edit populates fields, updates name/host without gatewaySecret, supports cancel and resets on remove',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1080);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _FakeRelayBridge();
    bridge.stored.add({
      'id': 'node-edit-1',
      'name': '原香港中继',
      'host': 'hk1.example.com',
      'port': 443,
      'fingerprint': _sampleFp,
      'gatewayId': _sampleGid,
      'secret': _sampleSecret,
      'enabled': true,
      'connected': false,
      'statusLabel': '已保存',
    });

    await tester.pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: false)));
    await tester.pumpAndSettle();

    // Tap Edit on existing node
    await tester.tap(find.byKey(const ValueKey('relay-edit-node-edit-1')));
    await tester.pumpAndSettle();

    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsOneWidget);
    expect(find.text('保存修改'), findsOneWidget);
    final secretField =
        tester.widget<TextField>(find.byKey(const ValueKey('relay-secret')));
    expect(secretField.decoration?.labelText, '网关密钥（留空保持原密钥，填写新密钥可轮换）');
    expect(secretField.controller?.text, isEmpty);
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-name'))).controller?.text,
      '原香港中继',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-host'))).controller?.text,
      'hk1.example.com',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-port'))).controller?.text,
      '443',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-gateway-id'))).controller?.text,
      _sampleGid,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-fingerprint'))).controller?.text,
      _sampleFp,
    );

    // Invalid non-empty secret during edit is rejected locally before RPC
    final callsBeforeBadSecret = bridge.calls.length;
    await tester.enterText(find.byKey(const ValueKey('relay-secret')), 'short');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();
    expect(bridge.calls.length, callsBeforeBadSecret);
    expect(
      tester.widget<Text>(find.byKey(const ValueKey('relay-notice'))).data,
      contains('网关密钥格式无效'),
    );

    // Clear secret, update name & host, save without gatewaySecret
    await tester.enterText(find.byKey(const ValueKey('relay-secret')), '');
    await tester.enterText(find.byKey(const ValueKey('relay-name')), '新香港中继');
    await tester.enterText(
        find.byKey(const ValueKey('relay-host')), 'hk2.example.com');
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();

    expect(bridge.calls.last.$1, RelayAction.save);
    final savePayload = bridge.calls.last.$2;
    expect(savePayload['id'], 'node-edit-1');
    expect(savePayload['name'], '新香港中继');
    expect(savePayload['host'], 'hk2.example.com');
    expect(savePayload.containsKey('gatewaySecret'), isFalse);

    // Updated in place; original secret preserved; editing state & fields cleared cleanly
    expect(bridge.stored.length, 1);
    expect(bridge.stored.single['id'], 'node-edit-1');
    expect(bridge.stored.single['name'], '新香港中继');
    expect(bridge.stored.single['host'], 'hk2.example.com');
    expect(bridge.stored.single['secret'], _sampleSecret);
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsNothing);
    expect(find.text('保存节点'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-name'))).controller?.text,
      isEmpty,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-host'))).controller?.text,
      isEmpty,
    );

    // Enter edit again, then cancel -> clears editing mode & form fields
    await tester.tap(find.byKey(const ValueKey('relay-edit-node-edit-1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('relay-edit-cancel')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsNothing);
    expect(find.text('保存节点'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-host'))).controller?.text,
      isEmpty,
    );

    // Enter edit again, then remove edited node -> clears editing mode & form fields
    await tester.tap(find.byKey(const ValueKey('relay-edit-node-edit-1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsOneWidget);
    await tester.tap(find.byKey(const ValueKey('relay-remove-node-edit-1')));
    await tester.pumpAndSettle();
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsNothing);
    expect(find.text('保存节点'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-name'))).controller?.text,
      isEmpty,
    );
  });

  testWidgets(
      'pasting rotated arrelay:// URI while editing preserves editingId and sends new gatewaySecret',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1080);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    const rotatedGid = 'fedcba9876543210fedcba9876543210';
    const rotatedFp =
        '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const rotatedSecret = 'Rotated_Secret_Token_For_Unit_Test_9876543210Z';

    final bridge = _FakeRelayBridge();
    bridge.stored.add({
      'id': 'node-rotate-1',
      'name': 'HK-Primary',
      'host': 'hk1.example.com',
      'port': 443,
      'fingerprint': _sampleFp,
      'gatewayId': _sampleGid,
      'secret': _sampleSecret,
      'enabled': true,
      'connected': false,
      'statusLabel': '已保存',
    });

    await tester.pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: false)));
    await tester.pumpAndSettle();

    await tester.tap(find.byKey(const ValueKey('relay-edit-node-rotate-1')));
    await tester.pumpAndSettle();

    // Paste rotated arrelay:// URI while editing
    const rotatedUri =
        'arrelay://$rotatedGid:$rotatedSecret@hk-rotated.example.com:8443?name=UriName#$rotatedFp';
    await tester.enterText(
        find.byKey(const ValueKey('relay-quick-paste')), rotatedUri);
    await tester.pumpAndSettle();

    // Editing mode stays active, existing non-empty name is kept, rotated fields & secret are filled, paste box cleared
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsOneWidget);
    expect(find.text('保存修改'), findsOneWidget);
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-quick-paste'))).controller?.text,
      isEmpty,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-name'))).controller?.text,
      'HK-Primary',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-host'))).controller?.text,
      'hk-rotated.example.com',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-port'))).controller?.text,
      '8443',
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-gateway-id'))).controller?.text,
      rotatedGid,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-fingerprint'))).controller?.text,
      rotatedFp,
    );
    expect(
      tester.widget<TextField>(find.byKey(const ValueKey('relay-secret'))).controller?.text,
      rotatedSecret,
    );

    // Save -> sends existing id + new gatewaySecret, updates node in place
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();

    expect(bridge.calls.last.$1, RelayAction.save);
    final payload = bridge.calls.last.$2;
    expect(payload['id'], 'node-rotate-1');
    expect(payload['name'], 'HK-Primary');
    expect(payload['host'], 'hk-rotated.example.com');
    expect(payload['port'], 8443);
    expect(payload['gatewayId'], rotatedGid);
    expect(payload['fingerprint'], rotatedFp);
    expect(payload['gatewaySecret'], rotatedSecret);

    expect(bridge.stored.length, 1);
    expect(bridge.stored.single['id'], 'node-rotate-1');
    expect(bridge.stored.single['secret'], rotatedSecret);
    expect(find.byKey(const ValueKey('relay-edit-cancel')), findsNothing);
    expect(find.textContaining(rotatedSecret), findsNothing);
  });

  testWidgets(
      'AR-REF-DESKTOP-FIXTURE: separates connectivity_only from full double-TLS verify and invalidates old verification on secret rotation',
      (tester) async {
    tester.view.physicalSize = const Size(1280, 1080);
    tester.view.devicePixelRatio = 1.0;
    addTearDown(tester.view.reset);

    final bridge = _FakeRelayBridge();
    bridge.stored.add({
      'id': 'node-verify-sep',
      'name': 'HK-Sep',
      'host': 'hk-sep.example.com',
      'port': 443,
      'fingerprint': _sampleFp,
      'gatewayId': _sampleGid,
      'secret': _sampleSecret,
      'enabled': true,
      'connected': true,
      'statusLabel': '已连接',
      'lastConnectMs': 236,
    });

    await tester
        .pumpWidget(_wrap(RelayCheckPanel(bridge: bridge, standalone: false)));
    await tester.pumpAndSettle();

    // Initial render shows control connect latency separately without inventing a verify RTT
    expect(find.textContaining('建连 236 ms'), findsOneWidget);
    expect(find.textContaining('完整验证'), findsNothing);

    // 1. Connectivity-only check MUST NEVER claim double-TLS / revocation pass!
    final now = DateTime.now().millisecondsSinceEpoch;
    bridge.onVerify = (_) => {
          'ok': true,
          'result': {
            'verificationLevel': 'connectivity_only',
            'connectMs': 19,
            'elapsedMs': 19,
            'outerTlsVerified': true,
            'innerTlsVerified': false,
            'revocationVerified': false,
            'checkedAt': now,
            'note': '只完成连通性检查，未完成完整验证（不抢占现有控制通道）。',
          },
        };
    await tester.tap(find.byKey(const ValueKey('relay-test-node-verify-sep')));
    await tester.pumpAndSettle();

    expect(find.textContaining('只完成连通性检查，未完成完整验证'), findsOneWidget);
    expect(find.textContaining('建连 19 ms'), findsOneWidget);
    expect(find.textContaining('双层 TLS'), findsNothing);
    expect(find.textContaining('完整验证通过'), findsNothing);

    // 2. Full verify succeeds and displays full verify RTT clearly
    bridge.onVerify = (_) => {
          'ok': true,
          'result': {
            'verificationLevel': 'full',
            'connectMs': 18,
            'elapsedMs': 4343,
            'outerTlsVerified': true,
            'innerTlsVerified': true,
            'revocationVerified': true,
            'checkedAt': now + 1000,
          },
        };
    await tester.tap(find.byKey(const ValueKey('relay-verify-node-verify-sep')));
    await tester.pumpAndSettle();

    expect(find.textContaining('完整验证通过 · 双层 TLS 与吊销校验通过 · 总耗时 4343 ms'),
        findsOneWidget);
    expect(find.textContaining('往返'), findsNothing);

    // 3. Rotating gatewaySecret via in-place edit MUST invalidate the old verification display immediately
    const rotatedSecret = 'Rotated_Secret_Invalidates_Verify_0123456789';
    await tester.tap(find.byKey(const ValueKey('relay-edit-node-verify-sep')));
    await tester.pumpAndSettle();
    await tester.enterText(
        find.byKey(const ValueKey('relay-secret')), rotatedSecret);
    await tester.tap(find.byKey(const ValueKey('relay-add')));
    await tester.pumpAndSettle();

    expect(find.textContaining('完整验证通过'), findsNothing);
    expect(find.textContaining('双层 TLS 与吊销校验通过'), findsNothing);
    expect(find.textContaining('4343 ms'), findsNothing);
    expect(find.textContaining(rotatedSecret), findsNothing);
  });

  test('shared relay-conformance-vectors.json host validation matches Dart validateRelayHost', () {
    final candidates = [
      File('../gateway/src/shared/__fixtures__/relay-conformance-vectors.json'),
      File('gateway/src/shared/__fixtures__/relay-conformance-vectors.json'),
    ];
    final fixture = candidates.firstWhere(
      (f) => f.existsSync(),
      orElse: () => throw StateError('Missing shared relay-conformance-vectors.json'),
    );
    final decoded = jsonDecode(fixture.readAsStringSync()) as Map<String, dynamic>;
    final vectors = (decoded['hostValidation'] as List).cast<Map<String, dynamic>>();
    expect(vectors.length, greaterThanOrEqualTo(20));
    for (final v in vectors) {
      final host = v['host'] as String;
      final expectedProd = v['expectedProd'] as bool;
      final err = validateRelayHost(host);
      expect(
        err == null,
        expectedProd,
        reason: 'Dart validateRelayHost mismatch for "$host" (${v['category']}): err=$err',
      );
    }
  });
}
