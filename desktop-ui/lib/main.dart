// AgentRelay Desktop Workbench — Flutter Web Entrypoint
// Directly reuses and adapts the upstream DSH Go Flutter Desktop UI (GNU AGPL-3.0).

import 'package:flutter/material.dart';
import 'package:flutter_localizations/flutter_localizations.dart';

import 'bridge/workbench_bridge.dart';
import 'desktop/desktop_frame.dart';
import 'views/relay_servers.dart';
import 'state/workbench_controller.dart';
import 'theme/theme.dart';

void main() {
  WidgetsFlutterBinding.ensureInitialized();
  runApp(const AgentRelayDesktopApp());
}

class AgentRelayDesktopApp extends StatefulWidget {
  const AgentRelayDesktopApp({
    super.key,
    this.controller,
    this.bridge,
  });

  final WorkbenchController? controller;
  final WorkbenchBridge? bridge;

  @override
  State<AgentRelayDesktopApp> createState() => _AgentRelayDesktopAppState();
}

class _AgentRelayDesktopAppState extends State<AgentRelayDesktopApp> {
  late final WorkbenchController _controller;
  late final bool _ownsController;

  @override
  void initState() {
    super.initState();
    _ownsController = widget.controller == null;
    _controller = widget.controller ?? WorkbenchController(bridge: widget.bridge);
    _controller.addListener(_onChanged);
    WidgetsBinding.instance.addPostFrameCallback((_) {
      _controller.bridge.dismissBootShell();
    });
  }

  void _onChanged() {
    if (mounted) setState(() {});
  }

  @override
  void dispose() {
    _controller.removeListener(_onChanged);
    if (_ownsController) {
      _controller.dispose();
    }
    super.dispose();
  }

  @override
  Widget build(BuildContext context) {
    return MaterialApp(
      title: 'AgentRelay 工作台',
      debugShowCheckedModeBanner: false,
      locale: const Locale('zh', 'CN'),
      supportedLocales: const [
        Locale('zh', 'CN'),
        Locale('en', 'US'),
      ],
      localizationsDelegates: const [
        GlobalMaterialLocalizations.delegate,
        GlobalWidgetsLocalizations.delegate,
        GlobalCupertinoLocalizations.delegate,
      ],
      themeMode: _controller.themeMode,
      theme: buildLightTheme(accent: _controller.accent),
      darkTheme: buildDarkTheme(accent: _controller.accent),
      home: Scaffold(
        body: _controller.hostInfo.relayCheckOnly
            ? RelayCheckPanel(bridge: _controller.bridge as RelayBridge,standalone:true)
            : DesktopFrame(controller: _controller),
      ),
    );
  }
}
