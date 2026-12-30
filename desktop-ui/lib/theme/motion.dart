// SPDX-FileCopyrightText: 2026 CikeSeven
// SPDX-License-Identifier: MIT
// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/theme/motion.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).
// Modified 2026-12-29 for AgentRelay Desktop UI: kept core desktop timing & curve tokens and reduced-motion support.

import 'package:flutter/material.dart';

abstract final class AppMotion {
  static const press = Duration(milliseconds: 90);
  static const quick = Duration(milliseconds: 160);
  static const standard = Duration(milliseconds: 240);
  static const collapse = Duration(milliseconds: 280);
  static const emphasized = Duration(milliseconds: 340);
  static const slow = Duration(milliseconds: 480);
  static const breath = Duration(milliseconds: 2400);

  static const std = Easing.standard;
  static const enter = Easing.emphasizedDecelerate;
  static const exit = Easing.emphasizedAccelerate;
  static const collapseCurve = Curves.easeInOutCubic;
  static const glide = Cubic(0.32, 0.72, 0.0, 1.0);

  static bool reduced(BuildContext context) => MediaQuery.maybeDisableAnimationsOf(context) ?? false;

  static Duration of(BuildContext context, Duration duration) => reduced(context) ? Duration.zero : duration;
}
