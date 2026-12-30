// SPDX-FileCopyrightText: 2026 CikeSeven
// SPDX-License-Identifier: MIT
// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/theme/backdrop.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI: kept the vertical fog-blue/slate gradient
// and primary/secondary corner glow painter; omitted native wallpaper video & disk ThemePack decoders.

import 'package:flutter/material.dart';

import 'surfaces.dart';

/// 全屏页面背景:**竖向雾蓝渐变 + 两团极淡的光**。
class AppBackdrop extends StatelessWidget {
  const AppBackdrop({super.key, required this.child, this.glow = true});

  final Widget child;
  final bool glow;

  @override
  Widget build(BuildContext context) {
    final s = DshSurfaces.of(context);
    return Stack(
      fit: StackFit.expand,
      children: [
        Positioned.fill(
          child: IgnorePointer(
            child: RepaintBoundary(
              child: CustomPaint(
                painter: _BackdropPainter(
                  top: s.backdropTop,
                  bottom: s.backdropBottom,
                  glowPrimary: glow ? s.glowPrimary : null,
                  glowSecondary: glow ? s.glowSecondary : null,
                ),
              ),
            ),
          ),
        ),
        Material(type: MaterialType.transparency, child: child),
      ],
    );
  }
}

class _BackdropPainter extends CustomPainter {
  const _BackdropPainter({
    required this.top,
    required this.bottom,
    this.glowPrimary,
    this.glowSecondary,
  });

  final Color top;
  final Color bottom;
  final Color? glowPrimary;
  final Color? glowSecondary;

  @override
  void paint(Canvas canvas, Size size) {
    if (size.isEmpty) return;
    final rect = Offset.zero & size;
    final gradient = LinearGradient(
      begin: Alignment.topCenter,
      end: Alignment.bottomCenter,
      colors: [top, bottom],
    );
    canvas.drawRect(rect, Paint()..shader = gradient.createShader(rect));
    final longest = size.longestSide;
    if (glowPrimary case final color?) {
      _glow(canvas, Offset(size.width * 0.92, 0), longest * 0.62, color);
    }
    if (glowSecondary case final color?) {
      _glow(canvas, Offset(0, size.height), longest * 0.55, color);
    }
  }

  void _glow(Canvas canvas, Offset center, double radius, Color color) {
    final bounds = Rect.fromCircle(center: center, radius: radius);
    canvas.drawRect(
      bounds,
      Paint()
        ..shader = RadialGradient(
          colors: [color, color.withValues(alpha: 0)],
          stops: const [0, 1],
        ).createShader(bounds),
    );
  }

  @override
  bool shouldRepaint(_BackdropPainter old) =>
      old.top != top ||
      old.bottom != bottom ||
      old.glowPrimary != glowPrimary ||
      old.glowSecondary != glowSecondary;
}
