// SPDX-FileCopyrightText: 2026 CikeSeven
// SPDX-License-Identifier: MIT
// Directly reused from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/theme/squircle.dart (GNU AGPL-3.0 in desktop-ui/LICENSE).

import 'package:flutter/widgets.dart';

/// 连续曲率圆角(超椭圆)。
typedef SquircleBorder = RoundedSuperellipseBorder;

abstract final class Squircle {
  static RoundedSuperellipseBorder border(double radius, {BorderSide side = BorderSide.none}) =>
      RoundedSuperellipseBorder(borderRadius: BorderRadius.all(Radius.circular(radius)), side: side);

  static Widget clip({required double radius, required Widget child, Clip clipBehavior = Clip.antiAlias}) =>
      ClipRSuperellipse(
        borderRadius: BorderRadius.all(Radius.circular(radius)),
        clipBehavior: clipBehavior,
        child: child,
      );
}
