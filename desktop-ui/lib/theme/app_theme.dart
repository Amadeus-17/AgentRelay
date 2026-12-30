// SPDX-FileCopyrightText: 2026 CikeSeven
// SPDX-License-Identifier: MIT
// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/theme/app_theme.dart & app/lib/ui/shell/sessions_drawer.dart & desktop_frame.dart (GNU AGPL-3.0).
// Modified 2026-12-29 for AgentRelay Desktop UI: Web-safe theme builder (no dart:io Platform),
// offline system font stack, and DSH Go sessionSelectionColor + desktopScrollbars helpers.

import 'package:flutter/material.dart';

import 'accent.dart';
import 'palette.dart';
import 'semantic_colors.dart';
import 'shapes.dart';
import 'squircle.dart';
import 'surfaces.dart';
import 'typography.dart';

ThemeData buildLightTheme({
  AppAccent accent = AppAccent.mist,
  bool glassBlur = true,
  Locale? glyphLocale = const Locale('zh', 'CN'),
}) => _build(
  DshPalette.lightScheme(accent),
  DshColors.forAccent(Brightness.light, accent),
  DshSurfaces.light(accent, blurEnabled: glassBlur),
  glyphLocale,
);

ThemeData buildDarkTheme({
  AppAccent accent = AppAccent.mist,
  bool glassBlur = true,
  Locale? glyphLocale = const Locale('zh', 'CN'),
}) => _build(
  DshPalette.darkScheme(accent),
  DshColors.forAccent(Brightness.dark, accent),
  DshSurfaces.dark(accent, blurEnabled: glassBlur),
  glyphLocale,
);

/// Soft selection fill behind the active sidebar item (reused from upstream sessions_drawer.dart).
Color sessionSelectionColor(BuildContext context) {
  final scheme = Theme.of(context).colorScheme;
  return scheme.primary.withValues(alpha: scheme.brightness == Brightness.dark ? 0.18 : 0.10);
}

/// Thin quiet scrollbars (reused from upstream desktop_frame.dart).
ScrollbarThemeData desktopScrollbars(ThemeData theme) {
  final ink = theme.colorScheme.onSurface;
  return ScrollbarThemeData(
    thickness: WidgetStateProperty.resolveWith((states) => states.contains(WidgetState.hovered) ? 7 : 5),
    radius: const Radius.circular(4),
    crossAxisMargin: 2,
    mainAxisMargin: 4,
    minThumbLength: 36,
    interactive: true,
    thumbColor: WidgetStateProperty.resolveWith(
      (states) => ink.withValues(
        alpha: states.contains(WidgetState.dragged)
            ? 0.40
            : states.contains(WidgetState.hovered)
            ? 0.28
            : 0.16,
      ),
    ),
    trackVisibility: const WidgetStatePropertyAll(false),
  );
}

ThemeData _build(
  ColorScheme scheme,
  DshColors colors,
  DshSurfaces surfaces,
  Locale? glyphLocale,
) {
  final isDark = scheme.brightness == Brightness.dark;
  final hairline = scheme.outlineVariant;
  final textTheme = AppType.withGlyphLocale(
    AppType.textTheme,
    glyphLocale,
  ).apply(
    bodyColor: scheme.onSurface,
    displayColor: scheme.onSurface,
    fontFamily: AppType.sansFamily,
    fontFamilyFallback: AppType.sansFallback,
  );
  final fieldFill = surfaces.card.fallbackFill;
  final popupFill = isDark ? scheme.surfaceContainerHigh : scheme.surfaceContainerLowest;

  final base = ThemeData(
    useMaterial3: true,
    colorScheme: scheme,
    scaffoldBackgroundColor: scheme.surface,
    canvasColor: scheme.surface,
    textTheme: textTheme,
    fontFamily: AppType.sansFamily,
    fontFamilyFallback: AppType.sansFallback,
    extensions: [colors, surfaces],
    visualDensity: VisualDensity.standard,
    splashColor: scheme.primary.withValues(alpha: 0.08),
    highlightColor: scheme.primary.withValues(alpha: 0.04),
    hoverColor: scheme.onSurface.withValues(alpha: 0.04),
    focusColor: scheme.primary.withValues(alpha: 0.12),
    iconTheme: IconThemeData(color: scheme.onSurfaceVariant, size: 20),
    cardTheme: CardThemeData(
      color: surfaces.card.fill,
      elevation: 0,
      margin: EdgeInsets.zero,
      clipBehavior: Clip.antiAlias,
      shape: AppShape.outlined(hairline, radius: AppShape.md, width: 0.5),
    ),
    inputDecorationTheme: InputDecorationThemeData(
      filled: true,
      fillColor: fieldFill,
      isDense: true,
      contentPadding: const EdgeInsets.symmetric(horizontal: 12, vertical: 10),
      border: OutlineInputBorder(
        borderRadius: AppShape.radiusSm,
        borderSide: BorderSide(color: hairline),
      ),
      enabledBorder: OutlineInputBorder(
        borderRadius: AppShape.radiusSm,
        borderSide: BorderSide(color: hairline),
      ),
      focusedBorder: OutlineInputBorder(
        borderRadius: AppShape.radiusSm,
        borderSide: BorderSide(color: scheme.primary, width: 1.5),
      ),
      hintStyle: TextStyle(color: colors.textTertiary, fontSize: 13),
    ),
    filledButtonTheme: FilledButtonThemeData(
      style: FilledButton.styleFrom(
        minimumSize: const Size(56, 36),
        padding: const EdgeInsets.symmetric(horizontal: 14, vertical: 8),
        elevation: 0,
        shape: Squircle.border(AppShape.sm),
        textStyle: textTheme.labelMedium?.copyWith(fontSize: 13),
      ),
    ),
    outlinedButtonTheme: OutlinedButtonThemeData(
      style: OutlinedButton.styleFrom(
        minimumSize: const Size(56, 36),
        padding: const EdgeInsets.symmetric(horizontal: 13, vertical: 8),
        foregroundColor: scheme.onSurface,
        shape: Squircle.border(AppShape.sm),
        textStyle: textTheme.labelMedium?.copyWith(fontSize: 13),
      ).copyWith(
        side: WidgetStateProperty.resolveWith(
          (states) => BorderSide(
            color: scheme.outline.withValues(alpha: states.contains(WidgetState.disabled) ? 0.18 : 0.36),
          ),
        ),
      ),
    ),
    textButtonTheme: TextButtonThemeData(
      style: TextButton.styleFrom(
        minimumSize: const Size(44, 34),
        foregroundColor: scheme.primary,
        shape: Squircle.border(AppShape.sm),
        textStyle: textTheme.labelMedium?.copyWith(fontSize: 13),
      ),
    ),
    dialogTheme: DialogThemeData(
      constraints: const BoxConstraints(minWidth: 300, maxWidth: 540),
      elevation: 0,
      backgroundColor: popupFill,
      surfaceTintColor: Colors.transparent,
      barrierColor: surfaces.scrim,
      shape: AppShape.outlined(hairline, radius: AppShape.lg, width: 0.75),
      titleTextStyle: textTheme.titleLarge,
      contentTextStyle: textTheme.bodyMedium?.copyWith(color: scheme.onSurfaceVariant),
    ),
    snackBarTheme: SnackBarThemeData(
      elevation: 0,
      behavior: SnackBarBehavior.floating,
      backgroundColor: scheme.inverseSurface,
      contentTextStyle: textTheme.bodyMedium?.copyWith(color: scheme.onInverseSurface),
      actionTextColor: scheme.inversePrimary,
      insetPadding: const EdgeInsets.fromLTRB(16, 8, 16, 16),
      shape: AppShape.card,
    ),
    dividerTheme: DividerThemeData(color: hairline, thickness: 0.5, space: 1),
    tooltipTheme: TooltipThemeData(
      decoration: BoxDecoration(color: scheme.inverseSurface, borderRadius: AppShape.radiusSm),
      textStyle: textTheme.bodySmall?.copyWith(color: scheme.onInverseSurface),
      waitDuration: const Duration(milliseconds: 450),
    ),
  );

  return base.copyWith(scrollbarTheme: desktopScrollbars(base));
}
