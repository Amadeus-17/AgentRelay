// Role-based icon abstraction inspired by upstream DSH Go app/lib/ui/theme/app_icons.dart
// Uses Flutter's built-in offline Material Icons (Apache-2.0) — zero upstream brand/mascot assets.

import 'package:flutter/material.dart';

abstract final class AppIcons {
  static const sidebar = Icons.view_sidebar_outlined;
  static const inspector = Icons.vertical_split_outlined;
  static const search = Icons.search_rounded;
  static const close = Icons.close_rounded;
  static const refresh = Icons.refresh_rounded;
  static const tasks = Icons.chat_bubble_outline_rounded;
  static const tasksActive = Icons.chat_bubble_rounded;
  static const apps = Icons.apps_rounded;
  static const devices = Icons.devices_rounded;
  static const settings = Icons.tune_rounded;
  static const computer = Icons.computer_rounded;
  static const phone = Icons.smartphone_rounded;
  static const lightMode = Icons.light_mode_outlined;
  static const darkMode = Icons.dark_mode_outlined;
  static const palette = Icons.palette_outlined;
  static const approval = Icons.gpp_maybe_outlined;
  static const question = Icons.help_outline_rounded;
  static const running = Icons.play_circle_outline_rounded;
  static const background = Icons.timelapse_rounded;
  static const queued = Icons.schedule_rounded;
  static const accepted = Icons.subdirectory_arrow_right_rounded;
  static const completed = Icons.check_circle_outline_rounded;
  static const failed = Icons.error_outline_rounded;
  static const interrupted = Icons.stop_circle_outlined;
  static const stale = Icons.warning_amber_rounded;
  static const idle = Icons.radio_button_unchecked_rounded;
  static const offline = Icons.cloud_off_rounded;
  static const online = Icons.wifi_rounded;
  static const folder = Icons.folder_open_rounded;
  static const verify = Icons.verified_user_outlined;
  static const save = Icons.save_outlined;
  static const copy = Icons.content_copy_rounded;
  static const reset = Icons.restart_alt_rounded;
  static const launch = Icons.open_in_new_rounded;
  static const terminal = Icons.terminal_rounded;
  static const logs = Icons.receipt_long_outlined;
  static const shield = Icons.shield_outlined;
  static const info = Icons.info_outline_rounded;
  static const keyboard = Icons.keyboard_outlined;
  static const code = Icons.code_rounded;
  static const source = Icons.gavel_rounded;
  static const start = Icons.play_arrow_rounded;
  static const stop = Icons.stop_rounded;
  static const check = Icons.check_rounded;
  static const minus = Icons.remove_rounded;
  static const autoMode = Icons.explore_outlined;
  static const arrowRight = Icons.chevron_right_rounded;
  static const expand = Icons.keyboard_arrow_down_rounded;
  static const collapse = Icons.keyboard_arrow_up_rounded;
  static const add = Icons.add_rounded;
  static const send = Icons.arrow_upward_rounded;
  static const stopGenerating = Icons.stop_rounded;
  static const trajectory = Icons.timeline_rounded;
  static const readFile = Icons.description_outlined;
  static const editFile = Icons.edit_outlined;
  static const plan = Icons.checklist_rounded;
  static const reply = Icons.chat_bubble_outline_rounded;
  static const step = Icons.auto_awesome_outlined;
  static const clearDraft = Icons.delete_sweep_outlined;
}
