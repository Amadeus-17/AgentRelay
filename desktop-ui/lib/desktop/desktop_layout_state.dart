// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/desktop/ui/desktop_layout_state.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI: adapted DesktopSection enum to AgentRelay sections
// (tasks, apps, devices) and preserved DesktopLayout column width / fold metrics.

import 'package:flutter/foundation.dart';

/// The top-level sections reachable from the desktop sidebar (Ctrl+1…3).
enum DesktopSection { gateway, devices, network, apps, monitor, storage, settings, tasks }

@immutable
class DesktopLayout {
  const DesktopLayout({this.sidebarWidth = defaultWidth, this.folded = false, this.loaded = false});

  static const defaultWidth = 284.0;
  static const minWidth = 236.0;
  static const maxWidth = 396.0;
  static const foldedWidth = 68.0;

  final double sidebarWidth;
  final bool folded;
  final bool loaded;

  DesktopLayout copyWith({double? sidebarWidth, bool? folded, bool? loaded}) => DesktopLayout(
    sidebarWidth: sidebarWidth ?? this.sidebarWidth,
    folded: folded ?? this.folded,
    loaded: loaded ?? this.loaded,
  );

  @override
  bool operator ==(Object other) =>
      other is DesktopLayout && other.sidebarWidth == sidebarWidth && other.folded == folded && other.loaded == loaded;

  @override
  int get hashCode => Object.hash(sidebarWidth, folded, loaded);
}
