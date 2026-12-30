// Original AgentRelay geometric assistant icons, brand mark, low-saturation status indicators,
// and upstream DSH Go shared glass controls (GlassCircleButton, GlassSegments, HeroStat).
// Contains ZERO upstream DSH Go brand logos, mascots, or restricted artwork (see ASSETS.md).
//
// GlassCircleButton adapted from upstream app/lib/ui/shell/page_frame.dart (GlassIconButton).
// GlassSegments adapted from upstream app/lib/ui/session/session_detail_page.dart.
// HeroStat adapted from upstream app/lib/ui/common/page_hero.dart.

import 'dart:math' as math;

import 'package:flutter/material.dart';

import '../models/workbench_models.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';

/// Original AgentRelay geometric relay icon (two linked nodes on a soft rounded tile).
class AgentRelayBrandMark extends StatelessWidget {
  const AgentRelayBrandMark({super.key, this.size = 24});

  final double size;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return SizedBox.square(
      dimension: size,
      child: CustomPaint(
        painter: _AgentRelayGlyphPainter(
          primary: scheme.primary,
          onPrimary: scheme.onPrimary,
          container: scheme.primaryContainer,
        ),
      ),
    );
  }
}

class _AgentRelayGlyphPainter extends CustomPainter {
  const _AgentRelayGlyphPainter({
    required this.primary,
    required this.onPrimary,
    required this.container,
  });

  final Color primary;
  final Color onPrimary;
  final Color container;

  @override
  void paint(Canvas canvas, Size size) {
    final rect = Offset.zero & size;
    final rrect = RRect.fromRectAndRadius(rect, Radius.circular(size.width * 0.28));
    canvas.drawRRect(rrect, Paint()..color = primary);

    final stroke = Paint()
      ..color = onPrimary
      ..style = PaintingStyle.stroke
      ..strokeWidth = size.width * 0.10
      ..strokeCap = StrokeCap.round;

    final p1 = Offset(size.width * 0.30, size.height * 0.66);
    final p2 = Offset(size.width * 0.52, size.height * 0.42);
    final p3 = Offset(size.width * 0.72, size.height * 0.34);

    canvas.drawLine(p1, p2, stroke);
    canvas.drawLine(p2, p3, stroke);

    final fill = Paint()..color = onPrimary;
    canvas.drawCircle(p1, size.width * 0.10, fill);
    canvas.drawCircle(p3, size.width * 0.11, fill);
  }

  @override
  bool shouldRepaint(_AgentRelayGlyphPainter old) =>
      old.primary != primary || old.onPrimary != onPrimary || old.container != container;
}

/// Accent colors for AgentRelay's original geometric assistant glyphs (NOT upstream brand assets).
Color assistantAccentColor(BuildContext context, WorkbenchAgent? agent) {
  final dark = Theme.of(context).brightness == Brightness.dark;
  return switch (agent) {
    WorkbenchAgent.codex => dark ? const Color(0xFF8AA8FF) : const Color(0xFF4F72EC),
    WorkbenchAgent.claude => dark ? const Color(0xFFF08D67) : const Color(0xFFD66A42),
    WorkbenchAgent.antigravity => dark ? const Color(0xFF66C2FF) : const Color(0xFF2896E8),
    null => Theme.of(context).colorScheme.primary,
  };
}

/// Clean original colorful mini vector icon for 全部 / Codex / Claude / Antigravity.
/// When [onSelectedDark] is true (inside a high-contrast dark/light solid pill), switches cleanly
/// to crisp high-contrast ink or tinted accent so it stays legible in both Light & Dark themes.
class AssistantMiniIcon extends StatelessWidget {
  const AssistantMiniIcon({
    super.key,
    required this.agent,
    this.size = 14,
    this.overrideColor,
  });

  /// Null represents the "全部" (All assistants) multi-node relay grid glyph.
  final WorkbenchAgent? agent;
  final double size;
  final Color? overrideColor;

  @override
  Widget build(BuildContext context) {
    final color = overrideColor ?? assistantAccentColor(context, agent);
    final secondary = overrideColor != null
        ? overrideColor!.withValues(alpha: 0.68)
        : switch (agent) {
            WorkbenchAgent.codex => Theme.of(context).brightness == Brightness.dark
                ? const Color(0xFFB5C7FF)
                : const Color(0xFF7B97F5),
            WorkbenchAgent.claude => Theme.of(context).brightness == Brightness.dark
                ? const Color(0xFFF7B194)
                : const Color(0xFFE78E6B),
            WorkbenchAgent.antigravity => Theme.of(context).brightness == Brightness.dark
                ? const Color(0xFF9EE0FF)
                : const Color(0xFF53B6F7),
            null => color.withValues(alpha: 0.72),
          };
    return SizedBox.square(
      dimension: size,
      child: CustomPaint(
        painter: _AssistantGlyphPainter(agent: agent, primary: color, secondary: secondary),
      ),
    );
  }
}

class _AssistantGlyphPainter extends CustomPainter {
  const _AssistantGlyphPainter({
    required this.agent,
    required this.primary,
    required this.secondary,
  });

  final WorkbenchAgent? agent;
  final Color primary;
  final Color secondary;

  @override
  void paint(Canvas canvas, Size size) {
    final w = size.width;
    final h = size.height;
    final c = Offset(w / 2, h / 2);

    switch (agent) {
      case null:
        // Original 4-node rounded grid glyph for "全部".
        final r = w * 0.16;
        final d = w * 0.22;
        final p1 = Paint()..color = primary;
        final p2 = Paint()..color = secondary;
        canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromCenter(center: c + Offset(-d, -d), width: r * 2, height: r * 2), Radius.circular(r * 0.55)), p1);
        canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromCenter(center: c + Offset(d, -d), width: r * 2, height: r * 2), Radius.circular(r * 0.55)), p2);
        canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromCenter(center: c + Offset(-d, d), width: r * 2, height: r * 2), Radius.circular(r * 0.55)), p2);
        canvas.drawRRect(RRect.fromRectAndRadius(Rect.fromCenter(center: c + Offset(d, d), width: r * 2, height: r * 2), Radius.circular(r * 0.55)), p1);

      case WorkbenchAgent.codex:
        // Original cobalt geometric hexagon with inner terminal chevron/core.
        final hex = Path();
        final rad = w * 0.45;
        for (var i = 0; i < 6; i++) {
          final a = (math.pi / 3) * i - math.pi / 6;
          final pt = Offset(c.dx + rad * math.cos(a), c.dy + rad * math.sin(a));
          if (i == 0) {
            hex.moveTo(pt.dx, pt.dy);
          } else {
            hex.lineTo(pt.dx, pt.dy);
          }
        }
        hex.close();
        canvas.drawPath(hex, Paint()..color = primary.withValues(alpha: 0.22));
        canvas.drawPath(
          hex,
          Paint()
            ..color = primary
            ..style = PaintingStyle.stroke
            ..strokeWidth = math.max(1.35, w * 0.11)
            ..strokeJoin = StrokeJoin.round,
        );
        // Inner code bracket mark
        final chev = Path()
          ..moveTo(c.dx - w * 0.13, c.dy - h * 0.13)
          ..lineTo(c.dx + w * 0.04, c.dy)
          ..lineTo(c.dx - w * 0.13, c.dy + h * 0.13);
        canvas.drawPath(
          chev,
          Paint()
            ..color = primary
            ..style = PaintingStyle.stroke
            ..strokeWidth = math.max(1.3, w * 0.11)
            ..strokeCap = StrokeCap.round
            ..strokeJoin = StrokeJoin.round,
        );
        canvas.drawCircle(Offset(c.dx + w * 0.14, c.dy + h * 0.12), w * 0.065, Paint()..color = secondary);

      case WorkbenchAgent.claude:
        // Original warm terracotta 8-ray geometric sunburst / spark.
        final rayPaint = Paint()
          ..color = primary
          ..style = PaintingStyle.stroke
          ..strokeWidth = math.max(1.35, w * 0.115)
          ..strokeCap = StrokeCap.round;
        final altPaint = Paint()
          ..color = secondary
          ..style = PaintingStyle.stroke
          ..strokeWidth = math.max(1.2, w * 0.095)
          ..strokeCap = StrokeCap.round;
        for (var i = 0; i < 8; i++) {
          final a = (math.pi / 4) * i;
          final inner = w * 0.14;
          final outer = i.isEven ? w * 0.44 : w * 0.36;
          canvas.drawLine(
            Offset(c.dx + inner * math.cos(a), c.dy + inner * math.sin(a)),
            Offset(c.dx + outer * math.cos(a), c.dy + outer * math.sin(a)),
            i.isEven ? rayPaint : altPaint,
          );
        }
        canvas.drawCircle(c, w * 0.10, Paint()..color = primary);

      case WorkbenchAgent.antigravity:
        // Original sky-cyan geometric ascending delta prism with split facet.
        final leftWing = Path()
          ..moveTo(c.dx, h * 0.12)
          ..lineTo(w * 0.14, h * 0.84)
          ..lineTo(c.dx - w * 0.04, h * 0.68)
          ..close();
        final rightWing = Path()
          ..moveTo(c.dx, h * 0.12)
          ..lineTo(w * 0.86, h * 0.84)
          ..lineTo(c.dx + w * 0.04, h * 0.68)
          ..close();
        canvas.drawPath(leftWing, Paint()..color = primary);
        canvas.drawPath(rightWing, Paint()..color = secondary);
        // Subtle lower orbit bar
        canvas.drawLine(
          Offset(w * 0.32, h * 0.72),
          Offset(w * 0.68, h * 0.72),
          Paint()
            ..color = primary
            ..strokeWidth = math.max(1.3, w * 0.10)
            ..strokeCap = StrokeCap.round,
        );
    }
  }

  @override
  bool shouldRepaint(_AssistantGlyphPainter old) =>
      old.agent != agent || old.primary != primary || old.secondary != secondary;
}

/// 36px soft-tinted rounded-square icon tile for Apps & Paths and Home Overview rows
/// (matching upstream AgentMark proportions in DSH-Go-30-agents-1280-light.png).
class AssistantIconTile extends StatelessWidget {
  const AssistantIconTile({
    super.key,
    required this.agent,
    this.size = 36,
    this.iconOverride,
    this.tintOverride,
  });

  final WorkbenchAgent? agent;
  final double size;
  final IconData? iconOverride;
  final Color? tintOverride;

  @override
  Widget build(BuildContext context) {
    final dark = Theme.of(context).brightness == Brightness.dark;
    final accent = tintOverride ?? assistantAccentColor(context, agent);
    final bg = iconOverride != null && tintOverride == null
        ? Theme.of(context).colorScheme.onSurface.withValues(alpha: dark ? 0.09 : 0.06)
        : accent.withValues(alpha: dark ? 0.18 : 0.13);
    final border = iconOverride != null && tintOverride == null
        ? Theme.of(context).colorScheme.onSurface.withValues(alpha: dark ? 0.10 : 0.06)
        : accent.withValues(alpha: dark ? 0.28 : 0.18);
    return DecoratedBox(
      decoration: ShapeDecoration(
        color: bg,
        shape: SquircleBorder(
          borderRadius: BorderRadius.circular(size * 0.28),
          side: BorderSide(color: border, width: 0.5),
        ),
      ),
      child: SizedBox.square(
        dimension: size,
        child: Center(
          child: iconOverride != null
              ? Icon(
                  iconOverride,
                  size: size * 0.50,
                  color: tintOverride ?? Theme.of(context).colorScheme.onSurfaceVariant,
                )
              : AssistantMiniIcon(agent: agent, size: size * 0.56),
        ),
      ),
    );
  }
}

/// Floating circular chrome-glass icon button (adapted directly from upstream
/// `GlassIconButton` in `page_frame.dart` & `chat_header.dart`).
class GlassCircleButton extends StatelessWidget {
  const GlassCircleButton({
    super.key,
    required this.icon,
    required this.onPressed,
    this.tooltip,
    this.size = 40,
    this.iconSize = 19,
    this.busy = false,
    this.active = false,
  });

  final IconData icon;
  final VoidCallback? onPressed;
  final String? tooltip;
  final double size;
  final double iconSize;
  final bool busy;
  final bool active;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final colors = DshColors.of(context);
    final enabled = onPressed != null && !busy;
    Widget button = SizedBox.square(
      dimension: size,
      child: GlassSurface(
        tier: GlassTier.chrome,
        circle: true,
        onTap: enabled ? onPressed : null,
        child: Center(
          child: busy
              ? SizedBox.square(
                  dimension: iconSize - 3,
                  child: CircularProgressIndicator(strokeWidth: 1.8, color: scheme.primary),
                )
              : Icon(
                  icon,
                  size: iconSize,
                  color: !enabled
                      ? colors.textDisabled
                      : active
                      ? scheme.primary
                      : scheme.onSurface,
                ),
        ),
      ),
    );
    if (tooltip != null && tooltip!.isNotEmpty) {
      button = Tooltip(message: tooltip!, child: button);
    }
    return Semantics(button: true, enabled: enabled, label: tooltip, child: button);
  }
}

/// Upstream-style segmented capsule control (adapted directly from `GlassSegments`
/// in `app/lib/ui/session/session_detail_page.dart`).
class GlassSegments extends StatelessWidget {
  const GlassSegments({
    super.key,
    required this.labels,
    required this.selectedIndex,
    required this.onSelected,
  });

  final List<String> labels;
  final int selectedIndex;
  final ValueChanged<int> onSelected;

  static const _inset = 3.0;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;
    final track = dark ? Colors.white.withValues(alpha: 0.07) : scheme.onSurface.withValues(alpha: 0.06);
    final thumb = dark ? Colors.white.withValues(alpha: 0.18) : Colors.white;
    final idx = selectedIndex.clamp(0, labels.length - 1);

    return DecoratedBox(
      decoration: ShapeDecoration(color: track, shape: const StadiumBorder()),
      child: SizedBox(
        height: 34,
        child: LayoutBuilder(
          builder: (context, constraints) {
            final segment = (constraints.maxWidth - 2 * _inset) / labels.length;
            return Stack(
              children: [
                AnimatedPositioned(
                  duration: AppMotion.of(context, AppMotion.quick),
                  curve: AppMotion.std,
                  left: _inset + idx * segment,
                  top: _inset,
                  bottom: _inset,
                  width: segment,
                  child: DecoratedBox(
                    decoration: ShapeDecoration(
                      color: thumb,
                      shape: const StadiumBorder(),
                      shadows: dark
                          ? null
                          : [
                              BoxShadow(
                                color: Colors.black.withValues(alpha: 0.08),
                                blurRadius: 6,
                                offset: const Offset(0, 1),
                              ),
                            ],
                    ),
                  ),
                ),
                Padding(
                  padding: const EdgeInsets.symmetric(horizontal: _inset),
                  child: Row(
                    children: [
                      for (var i = 0; i < labels.length; i++)
                        Expanded(
                          child: Semantics(
                            button: true,
                            selected: i == idx,
                            label: labels[i],
                            child: MouseRegion(
                              cursor: SystemMouseCursors.click,
                              child: GestureDetector(
                                behavior: HitTestBehavior.opaque,
                                onTap: () => onSelected(i),
                                child: Center(
                                  child: Padding(
                                    padding: const EdgeInsets.symmetric(horizontal: 6),
                                    child: Text(
                                      labels[i],
                                      maxLines: 1,
                                      overflow: TextOverflow.ellipsis,
                                      style: theme.textTheme.labelMedium?.copyWith(
                                        fontSize: 12.5,
                                        fontWeight: i == idx ? FontWeight.w600 : FontWeight.w500,
                                        color: i == idx ? scheme.onSurface : scheme.onSurfaceVariant,
                                      ),
                                    ),
                                  ),
                                ),
                              ),
                            ),
                          ),
                        ),
                    ],
                  ),
                ),
              ],
            );
          },
        ),
      ),
    );
  }
}

/// Upstream `HeroStat` (adapted from `app/lib/ui/common/page_hero.dart`):
/// tabular figure value on top, muted tiny label below.
class HeroStat extends StatelessWidget {
  const HeroStat({
    super.key,
    required this.value,
    required this.label,
    this.valueColor,
  });

  final String value;
  final String label;
  final Color? valueColor;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    return Semantics(
      label: '$label $value',
      excludeSemantics: true,
      child: Column(
        crossAxisAlignment: CrossAxisAlignment.start,
        mainAxisSize: MainAxisSize.min,
        children: [
          Text(
            value,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: AppType.tabular(
              theme.textTheme.titleLarge!.copyWith(
                fontSize: 19,
                fontWeight: FontWeight.w600,
                color: valueColor ?? theme.colorScheme.onSurface,
              ),
            ),
          ),
          const SizedBox(height: 2),
          Text(
            label,
            maxLines: 1,
            overflow: TextOverflow.ellipsis,
            style: theme.textTheme.bodySmall?.copyWith(color: colors.textTertiary, fontSize: 12),
          ),
        ],
      ),
    );
  }
}

/// Low-saturation status dot following DSH Go polish-guide rules.
class StatusDot extends StatelessWidget {
  const StatusDot({super.key, required this.color, this.size = 7});

  final Color color;
  final double size;

  @override
  Widget build(BuildContext context) {
    return DecoratedBox(
      decoration: BoxDecoration(color: color, shape: BoxShape.circle),
      child: SizedBox.square(dimension: size),
    );
  }
}

Color toneColor(BuildContext context, SemanticTone tone) {
  final scheme = Theme.of(context).colorScheme;
  final colors = DshColors.of(context);
  return switch (tone) {
    SemanticTone.danger => colors.danger,
    SemanticTone.warning => colors.warning,
    SemanticTone.active => scheme.primary,
    SemanticTone.violet => scheme.tertiary,
    SemanticTone.info => colors.info,
    SemanticTone.success => colors.success,
    SemanticTone.neutral => colors.textTertiary,
    SemanticTone.muted => colors.textDisabled,
  };
}

(Color bg, Color fg) toneContainerColors(BuildContext context, SemanticTone tone) {
  final scheme = Theme.of(context).colorScheme;
  final colors = DshColors.of(context);
  final dark = Theme.of(context).brightness == Brightness.dark;
  return switch (tone) {
    SemanticTone.danger => (colors.dangerContainer, colors.onDangerContainer),
    SemanticTone.warning => (colors.warningContainer, colors.onWarningContainer),
    SemanticTone.active => (scheme.primaryContainer, scheme.onPrimaryContainer),
    SemanticTone.violet => (scheme.tertiaryContainer, scheme.onTertiaryContainer),
    SemanticTone.info => (colors.infoContainer, colors.onInfoContainer),
    SemanticTone.success => (colors.successContainer, colors.onSuccessContainer),
    SemanticTone.neutral => (
      scheme.onSurface.withValues(alpha: dark ? 0.08 : 0.06),
      scheme.onSurfaceVariant,
    ),
    SemanticTone.muted => (
      scheme.onSurface.withValues(alpha: dark ? 0.06 : 0.045),
      colors.textTertiary,
    ),
  };
}

class StatusPill extends StatelessWidget {
  const StatusPill({
    super.key,
    required this.rawState,
    this.fallbackLabel,
    this.compact = false,
  });

  final String rawState;
  final String? fallbackLabel;
  final bool compact;

  @override
  Widget build(BuildContext context) {
    final meta = getStateDisplayMeta(rawState, fallbackLabel: fallbackLabel);
    final (bg, fg) = toneContainerColors(context, meta.tone);
    final dotColor = toneColor(context, meta.tone);
    return DecoratedBox(
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Padding(
        padding: EdgeInsets.symmetric(horizontal: compact ? 7 : 9, vertical: compact ? 2 : 3.5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            StatusDot(color: dotColor, size: compact ? 5.5 : 6),
            const SizedBox(width: 5),
            Text(
              meta.label,
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                color: fg,
                fontWeight: FontWeight.w600,
                fontSize: compact ? 10.5 : 11.5,
              ),
            ),
          ],
        ),
      ),
    );
  }
}

class AgentChipBadge extends StatelessWidget {
  const AgentChipBadge({super.key, required this.agent, this.runtimeLabel});

  final WorkbenchAgent agent;
  final String? runtimeLabel;

  @override
  Widget build(BuildContext context) {
    final colors = DshColors.of(context);
    final idx = switch (agent) {
      WorkbenchAgent.codex => 0,
      WorkbenchAgent.antigravity => 1,
      WorkbenchAgent.claude => 4,
    };
    final bg = colors.identity[idx];
    final fg = colors.onIdentity[idx];
    final text = runtimeLabel != null && runtimeLabel!.trim().isNotEmpty
        ? '${agent.label} · ${runtimeLabel!.trim()}'
        : agent.label;
    return DecoratedBox(
      decoration: BoxDecoration(color: bg, borderRadius: BorderRadius.circular(999)),
      child: Padding(
        padding: const EdgeInsets.symmetric(horizontal: 8, vertical: 2.5),
        child: Row(
          mainAxisSize: MainAxisSize.min,
          children: [
            AssistantMiniIcon(agent: agent, size: 11.5),
            const SizedBox(width: 4.5),
            Text(
              text,
              maxLines: 1,
              overflow: TextOverflow.ellipsis,
              style: Theme.of(context).textTheme.labelSmall?.copyWith(
                color: fg,
                fontWeight: FontWeight.w600,
                fontSize: 11,
              ),
            ),
          ],
        ),
      ),
    );
  }
}
