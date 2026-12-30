// Copyright 2026 AgentRelay contributors. AGPL-3.0.
import 'package:flutter/material.dart';
import '../bridge/workbench_bridge.dart';
import '../theme/theme.dart';

class ParsedRelayUri {
  const ParsedRelayUri({
    this.name,
    required this.host,
    required this.port,
    required this.fingerprint,
    required this.gatewayId,
    required this.gatewaySecret,
  });

  final String? name;
  final String host;
  final int port;
  final String fingerprint;
  final String gatewayId;
  final String gatewaySecret;
}

final _hex32Re = RegExp(r'^[0-9a-fA-F]{32}$');
final _hex64Re = RegExp(r'^[0-9a-fA-F]{64}$');
final _secretRe = RegExp(r'^[A-Za-z0-9_-]{32,64}$');
final _ipv4StrictRe =
    RegExp(r'^(?:0|[1-9][0-9]{0,2})(?:\.(?:0|[1-9][0-9]{0,2})){3}$');
final _dnsLabelRe = RegExp(r'^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$');
final _ctrlCharsRe = RegExp(r'[\x00-\x1f\x7f]');

String? validateRelayHost(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty ||
      trimmed.length > 253 ||
      trimmed.contains('://') ||
      trimmed.contains('/') ||
      trimmed.contains('\\') ||
      trimmed.contains('?') ||
      trimmed.contains('#') ||
      trimmed.contains('@') ||
      trimmed.contains('%') ||
      trimmed.contains('[') ||
      trimmed.contains(']') ||
      RegExp(r'[\x00-\x20\x7f]').hasMatch(trimmed)) {
    return '请输入有效的域名或单播 IPv4 / IPv6 地址，不含协议、端口或路径。';
  }
  if (trimmed.contains(':')) {
    try {
      final bytes = Uri.parseIPv6Address(trimmed);
      final isUnspecified = bytes.every((b) => b == 0);
      var isLoopback = bytes[15] == 1;
      for (var i = 0; i < 15; i++) {
        if (bytes[i] != 0) {
          isLoopback = false;
          break;
        }
      }
      final isMulticast = bytes[0] == 0xff;
      final isLinkLocal = bytes[0] == 0xfe && (bytes[1] & 0xc0) == 0x80;
      var isV4Mapped = bytes[10] == 0xff && bytes[11] == 0xff;
      for (var i = 0; i < 10; i++) {
        if (bytes[i] != 0) {
          isV4Mapped = false;
          break;
        }
      }
      if (isUnspecified ||
          isLoopback ||
          isMulticast ||
          isLinkLocal ||
          isV4Mapped) {
        return '请输入有效的单播 IPv6 地址，不能使用 ::、回环、链路本地、组播或 IPv4 映射地址。';
      }
      return null;
    } on FormatException {
      return '请输入有效的单播 IPv6 地址（不要在地址中包含端口）。';
    }
  }
  if (RegExp(r'^[0-9.]+$').hasMatch(trimmed)) {
    if (!_ipv4StrictRe.hasMatch(trimmed)) {
      return 'IPv4 地址格式无效。';
    }
    try {
      final bytes = Uri.parseIPv4Address(trimmed);
      final isZeroNet = bytes[0] == 0;
      final isLoopback = bytes[0] == 127;
      final isLinkLocal = bytes[0] == 169 && bytes[1] == 254;
      final isMulticastOrReserved = bytes[0] >= 224;
      if (isZeroNet || isLoopback || isLinkLocal || isMulticastOrReserved) {
        return '请输入有效的单播 IPv4 地址，不能使用 0.0.0.0/8、回环、链路本地、广播或组播地址。';
      }
      return null;
    } on FormatException {
      return 'IPv4 地址格式无效。';
    }
  }
  final lower = trimmed.toLowerCase();
  if (lower.startsWith('.') || lower.endsWith('.') || lower.contains('..')) {
    return '域名格式无效，请检查点号与标签。';
  }
  final labels = lower.split('.');
  if (labels.length < 2) {
    return '请输入完整域名（如 relay.example.com）或单播 IP 地址。';
  }
  for (final label in labels) {
    if (!_dnsLabelRe.hasMatch(label)) {
      return '域名包含无效字符或标签长度超限。';
    }
  }
  if (RegExp(r'^[0-9]+$').hasMatch(labels.last)) {
    return '域名格式无效。';
  }
  return null;
}

ParsedRelayUri parseArRelayUri(String raw) {
  final trimmed = raw.trim();
  if (trimmed.isEmpty || RegExp(r'[\x00-\x20\x7f]').hasMatch(trimmed)) {
    throw const FormatException('请粘贴完整的 arrelay:// 配置串（不含空格或换行）。');
  }
  if (!trimmed.toLowerCase().startsWith('arrelay://')) {
    throw const FormatException('配置串必须以 arrelay:// 开头。');
  }
  final hashIdx = trimmed.indexOf('#');
  if (hashIdx <= 'arrelay://'.length || hashIdx != trimmed.lastIndexOf('#')) {
    throw const FormatException('配置串缺少 # 后的 64 位证书指纹。');
  }
  final fp = trimmed.substring(hashIdx + 1).toLowerCase();
  if (!_hex64Re.hasMatch(fp)) {
    throw const FormatException('配置串中的证书指纹必须是 64 位十六进制 SHA-256。');
  }
  var body = trimmed.substring('arrelay://'.length, hashIdx);
  String? queryName;
  final qIdx = body.indexOf('?');
  if (qIdx != -1) {
    final queryStr = body.substring(qIdx + 1);
    body = body.substring(0, qIdx);
    try {
      final params = Uri.splitQueryString(queryStr);
      final rawName = params['name']?.trim();
      if (rawName != null &&
          rawName.isNotEmpty &&
          rawName.length <= 48 &&
          !_ctrlCharsRe.hasMatch(rawName)) {
        queryName = rawName;
      }
    } catch (_) {}
  }
  if (body.contains('/')) {
    throw const FormatException('配置串中不能包含额外路径。');
  }
  final atIdx = body.indexOf('@');
  if (atIdx <= 0 || atIdx != body.lastIndexOf('@')) {
    throw const FormatException('配置串格式应为 arrelay://<gatewayId>:<secret>@<host>:<port>#<fingerprint>。');
  }
  final userInfo = body.substring(0, atIdx);
  final hostPort = body.substring(atIdx + 1);
  final colonAuth = userInfo.indexOf(':');
  if (colonAuth <= 0 || colonAuth != userInfo.lastIndexOf(':')) {
    throw const FormatException('配置串凭据段应为 <gatewayId>:<secret>。');
  }
  final gid = userInfo.substring(0, colonAuth).toLowerCase();
  final secret = userInfo.substring(colonAuth + 1);
  if (!_hex32Re.hasMatch(gid)) {
    throw const FormatException('配置串中的 Gateway ID 必须是 32 位十六进制字符串。');
  }
  if (!_secretRe.hasMatch(secret)) {
    throw const FormatException('配置串中的网关密钥格式无效（需 32-64 位 base64url 字符）。');
  }

  String host;
  int port = 443;
  if (hostPort.startsWith('[')) {
    final closeIdx = hostPort.indexOf(']');
    if (closeIdx <= 1) {
      throw const FormatException('配置串中的 IPv6 地址格式无效。');
    }
    host = hostPort.substring(1, closeIdx);
    final rest = hostPort.substring(closeIdx + 1);
    if (rest.isNotEmpty) {
      if (!rest.startsWith(':')) {
        throw const FormatException('配置串中的端口格式无效。');
      }
      final parsedPort = int.tryParse(rest.substring(1), radix: 10);
      if (parsedPort == null) {
        throw const FormatException('配置串中的端口必须为整数。');
      }
      port = parsedPort;
    }
  } else {
    final firstColon = hostPort.indexOf(':');
    final lastColon = hostPort.lastIndexOf(':');
    if (firstColon != -1) {
      if (firstColon != lastColon) {
        throw const FormatException('配置串中的 IPv6 地址需使用方括号，例如 [2001:db8::1]:443。');
      }
      host = hostPort.substring(0, lastColon);
      final parsedPort = int.tryParse(hostPort.substring(lastColon + 1), radix: 10);
      if (parsedPort == null) {
        throw const FormatException('配置串中的端口必须为整数。');
      }
      port = parsedPort;
    } else {
      host = hostPort;
    }
  }

  final hostErr = validateRelayHost(host);
  if (hostErr != null) {
    throw FormatException(hostErr);
  }
  if (port < 1 || port > 65535) {
    throw const FormatException('端口范围为 1 至 65535。');
  }
  if (port == 22) {
    throw const FormatException('不能使用 SSH 22 端口，请填写独立的自建中继端口。');
  }
  return ParsedRelayUri(
    name: queryName,
    host: host.contains(':') ? host.toLowerCase() : host.toLowerCase(),
    port: port,
    fingerprint: fp,
    gatewayId: gid,
    gatewaySecret: secret,
  );
}

class RelayCheckPanel extends StatefulWidget {
  const RelayCheckPanel({
    super.key,
    required this.bridge,
    this.standalone = false,
    this.onChanged,
  });
  final RelayBridge bridge;
  final bool standalone;
  final VoidCallback? onChanged;
  @override
  State<RelayCheckPanel> createState() => _RelayCheckPanelState();
}

class _RelayCheckPanelState extends State<RelayCheckPanel> {
  final quickPaste = TextEditingController(),
      name = TextEditingController(),
      host = TextEditingController(),
      port = TextEditingController(text: '443'),
      gatewayId = TextEditingController(),
      fingerprint = TextEditingController(),
      gatewaySecret = TextEditingController();
  List<Map<String, dynamic>> items = [];
  final failures = <String, String>{};
  final checked = <String, Map<String, dynamic>>{};
  String? editingId;
  bool editingHasSecret = false;
  String? notice, target;
  bool noticeIsError = true;
  RelayAction? pending;
  int generation = 0;
  bool get busy => pending != null;

  @override
  void initState() {
    super.initState();
    request(RelayAction.list);
  }

  @override
  void didUpdateWidget(RelayCheckPanel oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (!identical(widget.bridge, oldWidget.bridge)) {
      generation++;
      pending = null;
      items = [];
      checked.clear();
      failures.clear();
      _resetFormFields();
      request(RelayAction.list);
    }
  }

  void _resetFormFields() {
    editingId = null;
    editingHasSecret = false;
    quickPaste.clear();
    name.clear();
    host.clear();
    port.text = '443';
    gatewayId.clear();
    fingerprint.clear();
    gatewaySecret.clear();
  }

  void _startEditing(Map<String, dynamic> item) {
    if (busy) return;
    final id = item['id'] as String?;
    if (id == null || id.isEmpty) return;
    setState(() {
      editingId = id;
      editingHasSecret = item['hasSecret'] == true;
      name.text = item['name']?.toString() ?? '';
      host.text = item['host']?.toString() ?? '';
      port.text = (item['port'] ?? 443).toString();
      gatewayId.text = item['gatewayId']?.toString() ?? '';
      fingerprint.text = item['fingerprint']?.toString() ?? '';
      gatewaySecret.clear();
      quickPaste.clear();
      notice = '正在编辑节点“${name.text}”，密钥留空将保持原密钥，填写新密钥或粘贴新配置串可轮换。';
      noticeIsError = false;
    });
  }

  void _cancelEditing() {
    if (busy) return;
    setState(() {
      _resetFormFields();
      notice = null;
    });
  }

  @override
  void dispose() {
    quickPaste.dispose();
    name.dispose();
    host.dispose();
    port.dispose();
    gatewayId.dispose();
    fingerprint.dispose();
    gatewaySecret.dispose();
    super.dispose();
  }

  List<Map<String, dynamic>>? _extractNodes(Map<String, dynamic> response) {
    final raw = response['relayNodes'] ?? response['items'];
    if (raw is! List) return null;
    return raw
        .whereType<Map>()
        .map((m) => m.map((k, v) => MapEntry(k.toString(), v)))
        .where((it) => it['id'] is String && (it['id'] as String).isNotEmpty)
        .toList();
  }

  Future<void> request(RelayAction action,
      [Map<String, dynamic> data = const {}]) async {
    if (busy) return;
    final id = data['id'] as String?;
    final token = ++generation;
    setState(() {
      pending = action;
      target = id;
      notice = null;
      if (action == RelayAction.verify || action == RelayAction.test) {
        checked.remove(id);
        failures.remove(id);
      }
    });
    Map<String, dynamic> response;
    try {
      response = await widget.bridge.relay(action, data);
    } catch (_) {
      response = {'ok': false, 'error': '无法联系本机中继组件，请稍后重试。'};
    }
    if (!mounted || token != generation) return;
    var notifyParent = false;
    setState(() {
      pending = null;
      target = null;
      final nodes = _extractNodes(response);
      if (response['ok'] != true || nodes == null) {
        // Keep updated node list on verify failure so saved unreachable nodes stay visible for retry.
        if (nodes != null) {
          items = nodes;
          if (editingId != null && !items.any((row) => row['id'] == editingId)) {
            _resetFormFields();
          }
          notifyParent = true;
        }
        final error = response['error']?.toString().trim();
        final reason =
            error != null && error.isNotEmpty ? error : '未收到有效的本机中继响应。';
        if (id != null &&
            (action == RelayAction.verify || action == RelayAction.test)) {
          failures[id] = reason;
        } else {
          notice = reason;
          noticeIsError = true;
        }
        return;
      }
      items = nodes;
      checked.removeWhere((key, _) => !items.any((row) => row['id'] == key));
      failures.removeWhere((key, _) => !items.any((row) => row['id'] == key));
      if (action == RelayAction.save || action == RelayAction.add) {
        final wasEditing = editingId != null;
        final savedId = (id != null && id.isNotEmpty) ? id : editingId;
        if (savedId != null && savedId.isNotEmpty) {
          checked.remove(savedId);
          failures.remove(savedId);
        }
        _resetFormFields();
        notice = wasEditing
            ? '已更新自建中继节点配置（密钥已安全存储，不再回显）。'
            : '已保存自建中继节点（密钥已安全存储，不再回显）。';
        noticeIsError = false;
        notifyParent = true;
      }
      if (editingId != null && !items.any((row) => row['id'] == editingId)) {
        _resetFormFields();
      }
      if (action == RelayAction.toggle) {
        notifyParent = true;
      }
      if (action == RelayAction.remove) {
        checked.remove(id);
        failures.remove(id);
        notifyParent = true;
      }
      if ((action == RelayAction.verify || action == RelayAction.test) &&
          id != null) {
        notifyParent = true;
        final rawResult = response['result'];
        final result = rawResult is Map
            ? rawResult.map((k, v) => MapEntry(k.toString(), v))
            : null;
        if (result != null && validMeasurement(result)) {
          checked[id] = result;
          failures.remove(id);
        } else {
          failures[id] = '未收到有效的验证结果。';
        }
      }
    });
    if (notifyParent) {
      widget.onChanged?.call();
    }
  }

  bool validMeasurement(Map<String, dynamic> result) {
    final elapsed = result['elapsedMs'];
    final at = result['checkedAt'] ?? result['at'];
    return elapsed is num &&
        elapsed.isFinite &&
        elapsed >= 0 &&
        at is int &&
        at > 0 &&
        at <= 8640000000000000 &&
        result['outerTlsVerified'] != false;
  }

  void _applyQuickPaste(String raw, {bool silentOnInvalid = false}) {
    final trimmed = raw.trim();
    if (trimmed.isEmpty) {
      if (!silentOnInvalid &&
          host.text.trim().isEmpty &&
          gatewayId.text.trim().isEmpty) {
        setState(() {
          notice = '请粘贴 arrelay:// 配置串。';
          noticeIsError = true;
        });
      }
      return;
    }
    try {
      final parsed = parseArRelayUri(trimmed);
      setState(() {
        if (parsed.name != null && name.text.trim().isEmpty) {
          name.text = parsed.name!;
        }
        host.text = parsed.host;
        port.text = parsed.port.toString();
        gatewayId.text = parsed.gatewayId;
        fingerprint.text = parsed.fingerprint;
        gatewaySecret.text = parsed.gatewaySecret;
        // Clear plaintext paste input immediately so the secret stays masked.
        quickPaste.clear();
        notice = editingId != null
            ? '已解析新配置并填充到当前编辑节点，核对后点击“保存修改”即可原地更新。'
            : '已自动填充中继配置，请填写或核对节点名称后点击“保存节点”。';
        noticeIsError = false;
      });
    } on FormatException catch (e) {
      if (!silentOnInvalid) {
        setState(() {
          notice = e.message;
          noticeIsError = true;
        });
      }
    }
  }

  void saveNode() {
    if (busy) return;
    final label = name.text.trim();
    final targetHost = host.text.trim();
    final portRaw = port.text.trim().isEmpty ? '443' : port.text.trim();
    final number = int.tryParse(portRaw, radix: 10);
    final gid = gatewayId.text.trim().toLowerCase();
    final fp = fingerprint.text.trim().toLowerCase();
    final secret = gatewaySecret.text.trim();

    if (label.isEmpty || label.length > 48 || _ctrlCharsRe.hasMatch(label)) {
      setState(() {
        notice = '请填写服务器名称，最长 48 字且不含控制字符。';
        noticeIsError = true;
      });
      return;
    }
    final hostError = validateRelayHost(targetHost);
    if (hostError != null) {
      setState(() {
        notice = hostError;
        noticeIsError = true;
      });
      return;
    }
    if (number == null || number < 1 || number > 65535) {
      setState(() {
        notice = '端口范围为 1 至 65535。';
        noticeIsError = true;
      });
      return;
    }
    if (number == 22) {
      setState(() {
        notice = '不能使用 SSH 22 端口，请填写独立的自建中继端口。';
        noticeIsError = true;
      });
      return;
    }
    if (!_hex32Re.hasMatch(gid)) {
      setState(() {
        notice = 'Gateway ID 必须是 32 位十六进制字符串。';
        noticeIsError = true;
      });
      return;
    }
    if (!_hex64Re.hasMatch(fp)) {
      setState(() {
        notice = '证书指纹必须是 64 位十六进制 SHA-256。';
        noticeIsError = true;
      });
      return;
    }
    final isEditing = editingId != null;
    if (!isEditing || secret.isNotEmpty) {
      if (!_secretRe.hasMatch(secret)) {
        setState(() {
          notice = '网关密钥格式无效（需 32-64 位 base64url 字符）。';
          noticeIsError = true;
        });
        return;
      }
    }

    final payload = <String, dynamic>{
      if (isEditing) 'id': editingId,
      'name': label,
      'host': targetHost.toLowerCase(),
      'port': number,
      'gatewayId': gid,
      'fingerprint': fp,
      if (secret.isNotEmpty) 'gatewaySecret': secret,
    };
    request(RelayAction.save, payload);
  }

  Widget field(
    String key,
    String label,
    TextEditingController controller, {
    bool numeric = false,
    bool obscure = false,
    String? hint,
    VoidCallback? onSubmit,
  }) =>
      TextField(
          key: ValueKey('relay-$key'),
          controller: controller,
          enabled: !busy,
          obscureText: obscure,
          autocorrect: false,
          enableSuggestions: false,
          keyboardType: numeric ? TextInputType.number : TextInputType.text,
          textInputAction:
              onSubmit != null ? TextInputAction.done : TextInputAction.next,
          onSubmitted: onSubmit != null ? (_) => onSubmit() : null,
          decoration: InputDecoration(
              labelText: label,
              hintText: hint,
              isDense: true,
              border:
                  OutlineInputBorder(borderRadius: BorderRadius.circular(12))));

  Widget form() => LayoutBuilder(builder: (context, size) {
        final narrow = size.maxWidth < 570;
        final colors = Theme.of(context).colorScheme;
        final isEditing = editingId != null;
        final editingBanner = !isEditing
            ? null
            : Container(
                key: const ValueKey('relay-edit-banner'),
                padding:
                    const EdgeInsets.symmetric(horizontal: 12, vertical: 8),
                decoration: BoxDecoration(
                  color: colors.primaryContainer.withValues(alpha: .45),
                  borderRadius: BorderRadius.circular(12),
                  border: Border.all(
                    color: colors.primary.withValues(alpha: .35),
                  ),
                ),
                child: Row(
                  children: [
                    Icon(Icons.edit_outlined, size: 18, color: colors.primary),
                    const SizedBox(width: 8),
                    Expanded(
                      child: Text(
                        editingHasSecret
                            ? '正在编辑已有节点（已保存原密钥，留空保持不变，填写新密钥或粘贴新配置串可轮换）'
                            : '正在编辑已有节点（可修改配置或填写新密钥）',
                        style: TextStyle(fontSize: 13, color: colors.onSurface),
                      ),
                    ),
                    const SizedBox(width: 8),
                    TextButton(
                      key: const ValueKey('relay-edit-cancel'),
                      onPressed: busy ? null : _cancelEditing,
                      child: const Text('取消编辑'),
                    ),
                  ],
                ),
              );

        final quickRow = Row(children: [
          Expanded(
            child: TextField(
              key: const ValueKey('relay-quick-paste'),
              controller: quickPaste,
              enabled: !busy,
              autocorrect: false,
              enableSuggestions: false,
              onChanged: (v) {
                if (v.trim().toLowerCase().startsWith('arrelay://') &&
                    v.contains('#')) {
                  _applyQuickPaste(v, silentOnInvalid: true);
                }
              },
              onSubmitted: (v) => _applyQuickPaste(v),
              decoration: InputDecoration(
                labelText: '一行快速粘贴配置串',
                hintText: 'arrelay://<gatewayId>:<secret>@<host>:<port>#<fingerprint>',
                prefixIcon: const Icon(Icons.bolt_outlined, size: 18),
                isDense: true,
                border: OutlineInputBorder(
                    borderRadius: BorderRadius.circular(12)),
              ),
            ),
          ),
          const SizedBox(width: 10),
          OutlinedButton(
            key: const ValueKey('relay-quick-paste-apply'),
            onPressed: busy ? null : () => _applyQuickPaste(quickPaste.text),
            child: const Text('解析填充'),
          ),
        ]);

        final fName = field('name', '服务器名称', name, hint: '例如：香港中继');
        final fHost = field('host', '域名或 IP（IPv4 / IPv6）', host,
            hint: 'relay.example.com 或公网 IP');
        final fPort = field('port', '端口', port, numeric: true, hint: '443');
        final fGid =
            field('gateway-id', 'Gateway ID（32 位十六进制）', gatewayId);
        final fFp = field(
            'fingerprint', '证书指纹 SHA-256（64 位十六进制）', fingerprint);
        final fSecret = field(
          'secret',
          isEditing
              ? '网关密钥（留空保持原密钥，填写新密钥可轮换）'
              : '网关密钥（仅写入，保存后不回显）',
          gatewaySecret,
          obscure: true,
          onSubmit: saveNode,
        );

        final submitButton = FilledButton.icon(
            key: const ValueKey('relay-add'),
            onPressed: busy ? null : saveNode,
            icon: Icon(isEditing ? Icons.save_outlined : Icons.add, size: 18),
            label: Text(
                pending == RelayAction.save || pending == RelayAction.add
                    ? '保存中…'
                    : (isEditing ? '保存修改' : '保存节点')));

        if (narrow) {
          return Column(
              crossAxisAlignment: CrossAxisAlignment.stretch,
              children: [
                if (editingBanner != null) ...[
                  editingBanner,
                  const SizedBox(height: 12),
                ],
                quickRow,
                const SizedBox(height: 12),
                fName,
                const SizedBox(height: 10),
                Row(children: [
                  Expanded(child: fHost),
                  const SizedBox(width: 10),
                  SizedBox(width: 92, child: fPort),
                ]),
                const SizedBox(height: 10),
                fGid,
                const SizedBox(height: 10),
                fFp,
                const SizedBox(height: 10),
                fSecret,
                const SizedBox(height: 12),
                Align(alignment: Alignment.centerRight, child: submitButton),
              ]);
        }
        return Column(
            crossAxisAlignment: CrossAxisAlignment.stretch,
            children: [
              if (editingBanner != null) ...[
                editingBanner,
                const SizedBox(height: 12),
              ],
              quickRow,
              const SizedBox(height: 12),
              Row(children: [
                Expanded(flex: 3, child: fName),
                const SizedBox(width: 10),
                Expanded(flex: 5, child: fHost),
                const SizedBox(width: 10),
                SizedBox(width: 92, child: fPort),
              ]),
              const SizedBox(height: 10),
              Row(children: [
                Expanded(flex: 4, child: fGid),
                const SizedBox(width: 10),
                Expanded(flex: 6, child: fFp),
              ]),
              const SizedBox(height: 10),
              Row(children: [
                Expanded(child: fSecret),
                const SizedBox(width: 12),
                submitButton,
              ]),
            ]);
      });

  String totalElapsed(num value) =>
      '总耗时 ${value.toStringAsFixed(value % 1 == 0 ? 0 : 1)} ms';

  String lastTime(int ms) {
    final date = DateTime.fromMillisecondsSinceEpoch(ms);
    String two(int v) => v.toString().padLeft(2, '0');
    return '${date.year}/${two(date.month)}/${two(date.day)} ${two(date.hour)}:${two(date.minute)}';
  }

  String _shortHex(String value, int keep) =>
      value.length <= keep ? value : '${value.substring(0, keep)}…';

  Widget row(Map<String, dynamic> item) {
    final id = item['id'] as String;
    final hostVal = item['host']?.toString() ?? '';
    final portVal = item['port']?.toString() ?? '';
    final address =
        '${hostVal.contains(':') ? '[$hostVal]' : hostVal}:$portVal';
    final fpVal = item['fingerprint']?.toString() ?? '';
    final gidVal = item['gatewayId']?.toString() ?? '';
    final hasSecret = item['hasSecret'] == true;
    final enabled = item['enabled'] != false;
    final connected = item['connected'] == true;
    final quarantined = item['quarantined'] == true;
    final conflictOwner = item['conflictOwnerName']?.toString().trim();
    final hasConflict = conflictOwner != null && conflictOwner.isNotEmpty;
    final serverStatusLabel = item['statusLabel']?.toString() ?? '';
    final lastConnectMs = item['lastConnectMs'];
    final lastVerifiedAt = item['lastVerifiedAt'];
    final lastVerifyRttMs = item['lastVerifyRttMs'];
    final persistedError = item['lastError']?.toString().trim();

    final colors = Theme.of(context).colorScheme;
    final testingNet = target == id && pending == RelayAction.test;
    final verifyingFull = target == id && pending == RelayAction.verify;
    final verifying = testingNet || verifyingFull;
    final error = failures[id] ??
        (checked[id] == null &&
                persistedError != null &&
                persistedError.isNotEmpty
            ? persistedError
            : null);
    final current = checked[id];

    String status;
    if (testingNet) {
      status = '正在测试网络…（外层 TLS 与证书指纹检查，不抢占控制连接）';
    } else if (verifyingFull) {
      status = widget.standalone
          ? '正在验证…（外层 TLS 指纹与 AR-RELAY/1 认证）'
          : '正在验证…（外层 TLS + 内层网关 TLS + 吊销校验）';
    } else if (quarantined) {
      status = '地址待修复 · ${persistedError ?? '旧版地址不符合安全规则，请编辑或移除。'}';
    } else if (error != null) {
      status = '验证失败 · $error';
    } else if (current != null) {
      final fullDoubleTls = current['outerTlsVerified'] == true &&
          current['innerTlsVerified'] == true &&
          current['revocationVerified'] == true &&
          current['verificationLevel'] != 'connectivity_only';
      final connectNum = current['connectMs'] is num
          ? current['connectMs'] as num
          : current['elapsedMs'] as num;
      final totalText = totalElapsed(current['elapsedMs'] as num);
      final noteText = current['note']?.toString().trim();
      if (fullDoubleTls) {
        status = '完整验证通过 · 双层 TLS 与吊销校验通过 · $totalText';
      } else {
        final baseNote = (noteText != null && noteText.isNotEmpty)
            ? noteText
            : '只完成连通性检查，未完成完整验证';
        status = '$baseNote · 建连 ${connectNum.toStringAsFixed(connectNum % 1 == 0 ? 0 : 1)} ms';
      }
    } else {
      final timingParts = <String>[];
      if (lastConnectMs is num && lastConnectMs.isFinite && lastConnectMs >= 0) {
        timingParts.add(
            '建连 ${lastConnectMs.toStringAsFixed(lastConnectMs % 1 == 0 ? 0 : 1)} ms');
      }
      if (lastVerifiedAt is int &&
          lastVerifiedAt > 0 &&
          lastVerifyRttMs is num &&
          lastVerifyRttMs.isFinite &&
          lastVerifyRttMs >= 0) {
        timingParts.add(
            '完整验证总耗时 ${lastVerifyRttMs.toStringAsFixed(lastVerifyRttMs % 1 == 0 ? 0 : 1)} ms（${lastTime(lastVerifiedAt)}）');
      }
      if (hasConflict) {
        status = '冲突未连接 · 与「$conflictOwner」共用同一控制通道，请编辑或移除';
      } else if (timingParts.isNotEmpty) {
        status = '${connected ? '中继控制通道已连接' : (serverStatusLabel.isNotEmpty ? serverStatusLabel : '已保存')} · ${timingParts.join(' · ')}';
      } else if (connected) {
        status = '中继控制通道已连接';
      } else if (serverStatusLabel.isNotEmpty) {
        status = serverStatusLabel;
      } else {
        status = enabled ? '已保存 · 尚未验证' : '已停用 · 尚未验证';
      }
    }

    final statusColor = (error != null || quarantined || hasConflict)
        ? colors.error
        : (current != null || verifying || connected)
            ? colors.primary
            : colors.onSurfaceVariant;

    final metaParts = <String>[
      address,
      if (gidVal.isNotEmpty) 'ID ${_shortHex(gidVal, 8)}',
      if (fpVal.isNotEmpty) '指纹 ${_shortHex(fpVal, 12)}',
      if (hasSecret) '密钥已保存',
    ];

    final badgeLabel = quarantined
        ? '地址待修复'
        : hasConflict
            ? '冲突未连接'
            : connected
                ? '已连接'
                : enabled
                    ? '已启用'
                    : '已停用';
    final badgeColor = (quarantined || hasConflict)
        ? colors.error
        : connected
            ? colors.primary
            : colors.onSurfaceVariant;

    final details =
        Column(crossAxisAlignment: CrossAxisAlignment.start, children: [
      Wrap(
        spacing: 8,
        runSpacing: 4,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Text(item['name']?.toString() ?? '未命名节点',
              style: const TextStyle(fontWeight: FontWeight.w600)),
          Container(
            padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
            decoration: BoxDecoration(
              color: badgeColor.withValues(alpha: .10),
              borderRadius: BorderRadius.circular(99),
            ),
            child: Text(
              badgeLabel,
              style: TextStyle(
                fontSize: 11,
                color: badgeColor,
              ),
            ),
          ),
          if (editingId == id)
            Container(
              padding: const EdgeInsets.symmetric(horizontal: 7, vertical: 2),
              decoration: BoxDecoration(
                color: colors.primary.withValues(alpha: .14),
                borderRadius: BorderRadius.circular(99),
              ),
              child: Text(
                '编辑中',
                style: TextStyle(
                  fontSize: 11,
                  fontWeight: FontWeight.w600,
                  color: colors.primary,
                ),
              ),
            ),
        ],
      ),
      const SizedBox(height: 3),
      SelectableText(metaParts.join('  ·  '),
          style: TextStyle(fontSize: 12.5, color: colors.onSurfaceVariant)),
      const SizedBox(height: 5),
      Row(crossAxisAlignment: CrossAxisAlignment.center, children: [
        if (verifying) ...[
          SizedBox(
              width: 13,
              height: 13,
              child: CircularProgressIndicator(
                  strokeWidth: 2, color: colors.primary)),
          const SizedBox(width: 7),
        ],
        Expanded(
            child: Text(status,
                key: ValueKey('relay-status-$id'),
                style: TextStyle(fontSize: 13, color: statusColor)))
      ])
    ]);

    final controls = Wrap(
        spacing: 6,
        runSpacing: 4,
        crossAxisAlignment: WrapCrossAlignment.center,
        children: [
          Row(mainAxisSize: MainAxisSize.min, children: [
            Text('启用',
                style:
                    TextStyle(fontSize: 12, color: colors.onSurfaceVariant)),
            Switch(
              key: ValueKey('relay-toggle-$id'),
              value: enabled,
              onChanged: (busy || (quarantined && !enabled))
                  ? null
                  : (v) =>
                      request(RelayAction.toggle, {'id': id, 'enabled': v}),
            ),
          ]),
          if (!widget.standalone)
            OutlinedButton(
                key: ValueKey('relay-test-$id'),
                onPressed: (busy || quarantined)
                    ? null
                    : () => request(RelayAction.test, {'id': id}),
                child: Text(testingNet ? '测试中…' : '测试网络')),
          OutlinedButton(
              key: ValueKey('relay-verify-$id'),
              onPressed: (busy || quarantined)
                  ? null
                  : () => request(RelayAction.verify, {'id': id}),
              child: Text(verifyingFull
                  ? '验证中…'
                  : (error != null ? '重试' : '验证'))),
          OutlinedButton(
              key: ValueKey('relay-edit-$id'),
              onPressed: busy ? null : () => _startEditing(item),
              child: const Text('编辑')),
          TextButton(
              key: ValueKey('relay-remove-$id'),
              onPressed:
                  busy ? null : () => request(RelayAction.remove, {'id': id}),
              child: const Text('移除'))
        ]);

    return Column(
        key: ValueKey('relay-row-$id'),
        crossAxisAlignment: CrossAxisAlignment.stretch,
        children: [
          const Divider(height: 28),
          LayoutBuilder(
              builder: (_, box) => box.maxWidth < 520
                  ? Column(
                      crossAxisAlignment: CrossAxisAlignment.start,
                      children: [details, const SizedBox(height: 8), controls])
                  : Row(children: [
                      Expanded(child: details),
                      const SizedBox(width: 12),
                      controls
                    ]))
        ]);
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), colors = theme.colorScheme;
    final panel = Material(
        color: colors.surface.withValues(alpha: .8),
        shape: RoundedRectangleBorder(
            borderRadius: BorderRadius.circular(22),
            side:
                BorderSide(color: colors.outlineVariant.withValues(alpha: .5))),
        child: Padding(
            padding: const EdgeInsets.all(22),
            child: Column(
                mainAxisSize: MainAxisSize.min,
                crossAxisAlignment: CrossAxisAlignment.stretch,
                children: [
                  Row(children: [
                    Icon(Icons.cloud_sync_outlined,
                        color: colors.primary, size: 22),
                    const SizedBox(width: 10),
                    Expanded(
                        child: Text('自建加密中继服务器（AR-RELAY/1）',
                            style: theme.textTheme.titleMedium
                                ?.copyWith(fontWeight: FontWeight.w600))),
                    IconButton(
                        key: const ValueKey('relay-refresh'),
                        tooltip: '刷新列表',
                        onPressed:
                            busy ? null : () => request(RelayAction.list),
                        icon: const Icon(Icons.refresh, size: 19))
                  ]),
                  Text(
                      widget.standalone
                          ? '使用 AR-RELAY/1 外层 TLS 指纹与 HMAC 认证探测自建中继节点（不依赖 SSH，支持域名或单播 IP）。'
                          : '支持域名或公网 IP，外层与内层双层端到端 TLS 加密；中继服务器不解密业务流量，密钥保存后不回显。',
                      style: TextStyle(
                          color: colors.onSurfaceVariant, fontSize: 13)),
                  const SizedBox(height: 18),
                  form(),
                  if (notice != null)
                    Padding(
                        padding: const EdgeInsets.only(top: 12),
                        child: Text(notice!,
                            key: const ValueKey('relay-notice'),
                            style: TextStyle(
                                color: noticeIsError
                                    ? colors.error
                                    : colors.primary))),
                  if (pending == RelayAction.list)
                    const Padding(
                        padding: EdgeInsets.only(top: 16),
                        child: LinearProgressIndicator(minHeight: 2)),
                  if (items.isEmpty && pending != RelayAction.list)
                    Padding(
                        padding: const EdgeInsets.only(top: 18),
                        child: Text(
                            '尚未添加自建中继节点。可粘贴一行 arrelay:// 配置串自动填充，或手动填写域名/IP、端口、指纹、Gateway ID 与密钥后保存。',
                            style: TextStyle(
                                color: colors.onSurfaceVariant, fontSize: 13))),
                  for (final item in items) row(item)
                ])));
    if (!widget.standalone) return panel;
    return AppBackdrop(
        child: SingleChildScrollView(
            padding: const EdgeInsets.symmetric(horizontal: 20, vertical: 36),
            child: Align(
                alignment: Alignment.topCenter,
                child: ConstrainedBox(
                    constraints: const BoxConstraints(maxWidth: 780),
                    child: panel))));
  }
}
