// SPDX-FileCopyrightText: 2026 CikeSeven
// SPDX-License-Identifier: MIT
// Adapted from https://github.com/ccch1mneyyy/dsh-Go (commit 8d197d8a9f0f77bdcaf953cc5c05e514425a1032)
// Source: app/lib/ui/chat/composer.dart (GNU AGPL-3.0 in desktop-ui/LICENSE; original MIT notice preserved
// in desktop-ui/THIRD_PARTY_NOTICES.md).
// Modified 2026-12-29 for AgentRelay Desktop UI:
// - Ported upstream `_ComposerRows` / `_RenderComposerRows` invariant single-slot render object so the
//   single keyed `TextField` NEVER unmounts/reparents across single-line <-> multiline expansion (preserving
//   browser `<textarea>` DOM node & keyboard focus seamlessly across Shift+Enter and long auto-wrap lines!).
// - Never toggles `TextField.readOnly` / `enabled` on in-flight send/stop/receipt transitions (preventing
//   Flutter Web semantics/input node teardown errors).
// - Floating chrome-glass capsule (48px single-line height, 28px -> 20px radius, 36px circular end-cap keys,
//   6px key gap), auto-growing up to 6 lines.
// - Image attachments enter the same per-thread draft from picker, paste or drag-and-drop.
// - Right primary button switching cleanly between Send (↑), turn-bound Stop (■), busy spinner, and disabled.
// - IME-safe Enter-to-send / Shift+Enter newline, per-thread isolated drafts, and explicit receipt feedback.

import 'dart:async';
import 'dart:convert';
import 'dart:math' as math;
import 'dart:ui' as ui;

import 'package:flutter/material.dart';
import 'package:flutter/rendering.dart';
import 'package:flutter/scheduler.dart';
import 'package:flutter/services.dart';

import '../models/workbench_models.dart';
import '../bridge/composer_images.dart';
import '../state/workbench_controller.dart';
import '../state/workbench_semantics.dart';
import '../theme/theme.dart';

const double _composerKeySize = 36.0;
const double _composerKeyGap = 6.0;
const double _composerFontSize = 15.0;
const double _composerLineHeight = 1.45;
const int _composerMaxLines = 6;

enum _ComposerMenuAction { image, refresh, openApp, copyMeta, clearDraft }

/// Real working floating bottom composer for the selected AgentRelay task.
class FloatingComposer extends StatefulWidget {
  const FloatingComposer({
    super.key,
    required this.controller,
    required this.task,
    required this.detail,
    required this.progress,
    required this.capability,
    required this.onLaunchOriginalApp,
    required this.onCopyMeta,
    this.dockAbove,
  });

  final WorkbenchController controller;
  final WorkbenchTaskItem task;
  final WorkbenchTaskDetail? detail;
  final WorkbenchTaskProgress progress;
  final WorkbenchComposerCapability capability;
  final VoidCallback onLaunchOriginalApp;
  final VoidCallback onCopyMeta;
  final Widget? dockAbove;

  @override
  State<FloatingComposer> createState() => _FloatingComposerState();
}

class _FloatingComposerState extends State<FloatingComposer>
    with SingleTickerProviderStateMixin {
  // Stable key keeps the single TextField & EditableText DOM node alive across all layout transitions.
  final GlobalKey _fieldKey = GlobalKey();
  late final TextEditingController _textController = TextEditingController(
    text: widget.controller.draftFor(widget.task.identityKey),
  );
  final FocusNode _focusNode = FocusNode();
  late final ValueNotifier<bool> _draftEmpty =
      ValueNotifier<bool>(_textController.text.trim().isEmpty);

  // Exact upstream single-animation motion driving single-row <-> two-row composer geometry without reparenting.
  late final AnimationController _openController = AnimationController(
    vsync: this,
    duration: AppMotion.collapse,
    value: _textController.text.contains('\n') ? 1.0 : 0.0,
  );
  late final CurvedAnimation _open =
      CurvedAnimation(parent: _openController, curve: AppMotion.collapseCurve);
  late final CurvedAnimation _footerFade = CurvedAnimation(
    parent: _open,
    curve: const Interval(0.35, 1.0, curve: Curves.easeOut),
    reverseCurve: const Interval(0.0, 0.55, curve: Curves.easeIn),
  );

  double? _restWidth;
  bool _measureScheduled = false;
  bool _recheckAfterMeasure = false;
  bool _suppressDraftSync = false;
  int _lastSyncedDraftVersion = 0;

  String get _identityKey => widget.task.identityKey;
  late ComposerImageInput _imageInput;
  bool _readingImages = false;
  bool _dragOver = false;
  String? _imageError;

  void _bindImages() {
    final key = _identityKey;
    _readingImages = _dragOver = false;
    _imageError = null;
    _imageInput = ComposerImageInput((event) {
      if (!mounted || _identityKey != key) return;
      setState(() {
        if (event['hover'] is bool) _dragOver = event['hover'] as bool;
        if (event['busy'] is bool) _readingImages = event['busy'] as bool;
        _imageError = event['error'] as String?;
      });
      if (event['images'] is List) {
        if (widget.controller.isSending(key) ||
            widget.controller.isStopping(key)) {
          setState(() => _imageError = '正在处理上一条消息，请稍后再添加图片。');
          return;
        }
        final files = [
          ...widget.controller.imagesFor(key),
          for (final item in event['images'] as List)
            Map<String, String>.from(item as Map)
        ];
        if (files.length > 8 ||
            files.fold<int>(0, (n, f) => n + _imageBytes(f['data']!)) >
                640 * 1024) {
          setState(() => _imageError = '每条消息最多 8 张图片，合计不超过 640 KiB。');
          return;
        }
        widget.controller.updateImages(key, files);
        _focusNode.requestFocus();
      }
    });
  }

  @override
  void initState() {
    super.initState();
    _bindImages();
    _lastSyncedDraftVersion = widget.controller.draftVersionFor(_identityKey);
    _textController.addListener(_onTextChanged);
  }

  @override
  void didChangeDependencies() {
    super.didChangeDependencies();
    WidgetsBinding.instance
        .addPostFrameCallback((_) => _syncOpen(canMeasure: true));
  }

  @override
  void didUpdateWidget(FloatingComposer oldWidget) {
    super.didUpdateWidget(oldWidget);
    final keyChanged = oldWidget.task.identityKey != widget.task.identityKey;
    if (keyChanged) {
      _imageInput.dispose();
      _bindImages();
    }
    final nextVersion = widget.controller.draftVersionFor(_identityKey);
    final versionChanged = nextVersion != _lastSyncedDraftVersion;
    if (keyChanged || versionChanged) {
      _lastSyncedDraftVersion = nextVersion;
      final saved = widget.controller.draftFor(_identityKey);
      if (_textController.text != saved) {
        _suppressDraftSync = true;
        _textController.value = TextEditingValue(
          text: saved,
          selection: TextSelection.collapsed(offset: saved.length),
        );
        _suppressDraftSync = false;
      }
      _draftEmpty.value = saved.trim().isEmpty;
      _syncOpen(fromDraft: true);
    }
  }

  @override
  void dispose() {
    _imageInput.dispose();
    _textController.removeListener(_onTextChanged);
    _draftEmpty.dispose();
    _footerFade.dispose();
    _open.dispose();
    _openController.dispose();
    _textController.dispose();
    _focusNode.dispose();
    super.dispose();
  }

  void _applyOpen(bool open) {
    if (!mounted) return;
    _openController.duration = AppMotion.of(context, AppMotion.collapse);
    if (open &&
        _openController.status != AnimationStatus.forward &&
        !_openController.isCompleted) {
      unawaited(_openController.forward());
    } else if (!open &&
        _openController.status != AnimationStatus.reverse &&
        !_openController.isDismissed) {
      unawaited(_openController.reverse());
    }
  }

  /// Exact upstream `_draftWrapsOnOneRow()`: measures whether the live `RenderBox`
  /// wraps past one line at the collapsed single-row width.
  bool _draftWrapsOnOneRow() {
    final rest = _restWidth;
    if (rest == null || rest <= 0) return false;
    final box = _fieldKey.currentContext?.findRenderObject();
    if (box is! RenderBox || !box.attached) return false;
    final line = MediaQuery.textScalerOf(context).scale(_composerFontSize) *
        _composerLineHeight;
    final textPad = math.max(4.0, (_composerKeySize - line) / 2);
    final singleLine = line + 2 * textPad;
    final height =
        box.getDryLayout(BoxConstraints.tightFor(width: rest)).height;
    return height > singleLine + line * 0.5;
  }

  void _scheduleMeasure({bool fromDraft = false}) {
    if (_measureScheduled) {
      final phase = WidgetsBinding.instance.schedulerPhase;
      if (phase == SchedulerPhase.postFrameCallbacks ||
          (fromDraft && phase == SchedulerPhase.persistentCallbacks)) {
        _recheckAfterMeasure = true;
      }
      return;
    }
    _measureScheduled = true;
    WidgetsBinding.instance
      ..addPostFrameCallback((_) {
        _measureScheduled = false;
        if (_recheckAfterMeasure) {
          _recheckAfterMeasure = false;
          _scheduleMeasure();
          return;
        }
        _syncOpen(canMeasure: true);
      })
      ..ensureVisualUpdate();
  }

  void _onRestWidthChanged(double width) {
    final prev = _restWidth;
    _restWidth = width;
    if (prev != null && (width - prev).abs() <= 0.5) return;
    if (_textController.text.isNotEmpty) _scheduleMeasure();
  }

  void _syncOpen({bool canMeasure = false, bool fromDraft = false}) {
    if (!mounted) return;
    final text = _textController.text;
    if (text.isEmpty) {
      _applyOpen(false);
      return;
    }
    if (text.contains('\n')) {
      _applyOpen(true);
      return;
    }
    if (!canMeasure) {
      _scheduleMeasure(fromDraft: fromDraft);
      return;
    }
    _applyOpen(_draftWrapsOnOneRow());
  }

  void _onTextChanged() {
    if (_suppressDraftSync) return;
    final text = _textController.text;
    widget.controller.setDraft(_identityKey, text);
    _draftEmpty.value = text.trim().isEmpty;
    _syncOpen(fromDraft: true);
  }

  KeyEventResult _handleKeyEvent(FocusNode node, KeyEvent event) {
    if (event is! KeyDownEvent && event is! KeyRepeatEvent)
      return KeyEventResult.ignored;

    // 100% safe for Chinese / Japanese / Korean IME composition: NEVER submit on IME Enter!
    final composing = _textController.value.composing;
    if (composing.isValid && !composing.isCollapsed) {
      return KeyEventResult.ignored;
    }

    final key = event.logicalKey;
    if (key != LogicalKeyboardKey.enter &&
        key != LogicalKeyboardKey.numpadEnter) {
      return KeyEventResult.ignored;
    }

    final kb = HardwareKeyboard.instance;
    if (kb.isShiftPressed) {
      // Shift+Enter inserts a clean newline inside the invariant multiline TextField.
      return KeyEventResult.ignored;
    }

    final plainEnter =
        !kb.isControlPressed && !kb.isAltPressed && !kb.isMetaPressed;
    if (!plainEnter) {
      return KeyEventResult.ignored;
    }

    if (event is KeyRepeatEvent) {
      return KeyEventResult.handled;
    }

    final hasText = _textController.text.trim().isNotEmpty;
    final busy = widget.controller.isSending(_identityKey) ||
        widget.controller.isStopping(_identityKey);
    if ((hasText || widget.controller.imagesFor(_identityKey).isNotEmpty) &&
        widget.capability.canSend &&
        !busy &&
        !_readingImages) {
      unawaited(_submitSend());
    }
    return KeyEventResult.handled;
  }

  Future<void> _submitSend() async {
    if (_imageError != null) setState(() => _imageError = null);
    await widget.controller.sendCurrentDraft(widget.task);
  }

  Future<void> _submitStop() async {
    await widget.controller.stopCurrentTask(widget.task);
  }

  void _handleMenuSelection(_ComposerMenuAction action) {
    switch (action) {
      case _ComposerMenuAction.image:
        _imageInput.choose();
      case _ComposerMenuAction.refresh:
        unawaited(widget.controller.refreshSelectedTaskDetail());
        widget.controller.triggerSnapshotRefresh(fresh: true, immediate: true);
      case _ComposerMenuAction.openApp:
        widget.onLaunchOriginalApp();
      case _ComposerMenuAction.copyMeta:
        widget.onCopyMeta();
      case _ComposerMenuAction.clearDraft:
        if (_imageError != null) setState(() => _imageError = null);
        widget.controller.clearDraft(_identityKey);
    }
  }

  String _resolvePlaceholder() {
    final cap = widget.capability;
    if (!cap.canSend) {
      return sanitizePlainText(cap.sendDisabledReason, '当前会话暂不支持直接发送');
    }
    if (cap.placeholder != null && cap.placeholder!.trim().isNotEmpty) {
      return sanitizePlainText(cap.placeholder!.trim());
    }
    if (widget.progress.active) {
      if (cap.sendMode == 'queue') return '运行中 · 发送后将加入排队';
      return '运行中 · 可直接插话补充';
    }
    return '给 ${widget.task.agent.label} 发消息…';
  }

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final colors = DshColors.of(context);
    final dark = theme.brightness == Brightness.dark;
    final cap = widget.capability;

    final sending = widget.controller.isSending(_identityKey);
    final stopping = widget.controller.isStopping(_identityKey);
    final busy = sending || stopping || _readingImages;
    final files = widget.controller.imagesFor(_identityKey);
    _imageInput.sync(files.length,
        files.fold<int>(0, (n, f) => n + _imageBytes(f['data']!)));
    final line = MediaQuery.textScalerOf(context).scale(_composerFontSize) *
        _composerLineHeight;
    final textPad = math.max(4.0, (_composerKeySize - line) / 2);

    // Single invariant keyed TextField: NEVER unmounted/reparented, NEVER toggles readOnly/enabled!
    final textField = Focus(
      key: _fieldKey,
      canRequestFocus: false,
      skipTraversal: true,
      onKeyEvent: _handleKeyEvent,
      child: TextField(
        key: const ValueKey('composer-text-field'),
        controller: _textController,
        focusNode: _focusNode,
        minLines: 1,
        maxLines: _composerMaxLines,
        keyboardType: TextInputType.multiline,
        textInputAction: TextInputAction.newline,
        style: theme.textTheme.bodyLarge?.copyWith(
          fontSize: _composerFontSize,
          height: _composerLineHeight,
          color: scheme.onSurface,
        ),
        cursorColor: scheme.primary,
        decoration: InputDecoration(
          hintText: _resolvePlaceholder(),
          hintMaxLines: 1,
          hintStyle: theme.textTheme.bodyLarge?.copyWith(
            fontSize: _composerFontSize,
            height: _composerLineHeight,
            color: colors.textTertiary,
            overflow: TextOverflow.ellipsis,
          ),
          filled: false,
          isDense: true,
          border: InputBorder.none,
          enabledBorder: InputBorder.none,
          focusedBorder: InputBorder.none,
          disabledBorder: InputBorder.none,
          contentPadding: EdgeInsets.symmetric(vertical: textPad),
        ),
      ),
    );

    final errorText =
        _imageError ?? widget.controller.composerErrorFor(_identityKey);
    final noticeText = widget.controller.composerNoticeFor(_identityKey);

    // Fixed slots keep the composer GlassSurface & TextField in an invariant Element slot
    // even when error/notice banners or the thin TaskProgressBar appear or disappear!
    return Column(
      mainAxisSize: MainAxisSize.min,
      crossAxisAlignment: CrossAxisAlignment.stretch,
      children: [
        if (errorText != null && errorText.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: _ComposerFeedbackPill(
              key: const ValueKey('composer-error-banner'),
              text: errorText,
              isError: true,
              onDismiss: () {
                setState(() => _imageError = null);
                widget.controller.dismissComposerFeedback(_identityKey);
              },
            ),
          )
        else if (noticeText != null && noticeText.isNotEmpty)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: _ComposerFeedbackPill(
              key: const ValueKey('composer-notice-banner'),
              text: noticeText,
              isError: false,
              onDismiss: () =>
                  widget.controller.dismissComposerFeedback(_identityKey),
            ),
          )
        else
          const SizedBox.shrink(),
        if (widget.dockAbove != null)
          Padding(
            padding: const EdgeInsets.only(bottom: 6),
            child: widget.dockAbove!,
          )
        else
          const SizedBox.shrink(),
        if (_dragOver || _readingImages || files.isNotEmpty)
          _AttachmentStrip(
              files: files,
              hover: _dragOver,
              busy: busy,
              reading: _readingImages,
              onRemove: (index) {
                if (_imageError != null) setState(() => _imageError = null);
                widget.controller
                    .updateImages(_identityKey, [...files]..removeAt(index));
              })
        else
          const SizedBox.shrink(),
        AnimatedBuilder(
          key: const ValueKey('floating-composer'),
          animation: _open,
          child: Padding(
            padding: const EdgeInsets.all(_composerKeyGap),
            child: ValueListenableBuilder<bool>(
              valueListenable: _draftEmpty,
              builder: (context, isEmpty, fieldChild) {
                final hasDraft = !isEmpty || files.isNotEmpty;
                final showStop = !hasDraft && cap.canStopSafely;
                final canTriggerPrimary = !busy &&
                    (showStop ? cap.canStopSafely : (hasDraft && cap.canSend));

                final primaryTooltip = busy
                    ? (stopping ? '正在停止…' : '正在发送…')
                    : showStop
                        ? '停止当前轮次'
                        : hasDraft
                            ? (cap.canSend
                                ? '发送消息 (Enter)'
                                : sanitizePlainText(
                                    cap.sendDisabledReason, '当前暂不可发送'))
                            : (!cap.canSend
                                ? sanitizePlainText(
                                    cap.sendDisabledReason, '当前暂不可发送')
                                : cap.canStop && !cap.hasVerifiableTurnBinding
                                    ? sanitizePlainText(cap.stopDisabledReason,
                                        '缺少可校验的当前轮次标识，无法安全停止。')
                                    : '输入消息后按 Enter 发送');

                return _ComposerRows(
                  open: _open,
                  onRestWidthChanged: _onRestWidthChanged,
                  text: fieldChild!,
                  leading: _ComposerPlusMenu(
                    hasDraft: hasDraft,
                    onSelected: _handleMenuSelection,
                  ),
                  footer: FadeTransition(
                    opacity: _footerFade,
                    child: Align(
                      alignment: Alignment.centerLeft,
                      child: Padding(
                        padding: const EdgeInsets.symmetric(horizontal: 4),
                        child: Text(
                          cap.canSend
                              ? 'Enter 发送 · Shift+Enter 换行'
                              : _resolvePlaceholder(),
                          maxLines: 1,
                          overflow: TextOverflow.ellipsis,
                          style: theme.textTheme.labelSmall?.copyWith(
                            fontSize: 11.5,
                            color: dark
                                ? colors.textTertiary.withValues(alpha: 0.85)
                                : colors.textTertiary,
                          ),
                        ),
                      ),
                    ),
                  ),
                  trailing: SizedBox(
                    height: _composerKeySize,
                    child: _ComposerPrimaryButton(
                      showStop: showStop,
                      busy: busy,
                      enabled: canTriggerPrimary,
                      tooltip: primaryTooltip,
                      onPressed: !canTriggerPrimary
                          ? null
                          : () {
                              if (showStop) {
                                unawaited(_submitStop());
                              } else {
                                unawaited(_submitSend());
                              }
                            },
                    ),
                  ),
                );
              },
              child: textField,
            ),
          ),
          builder: (context, child) => GlassSurface(
            tier: GlassTier.chrome,
            borderRadius: BorderRadius.lerp(
                AppShape.radiusXl, AppShape.radiusLg, _open.value),
            child: child,
          ),
        ),
      ],
    );
  }
}

/// Ported directly from upstream `app/lib/ui/chat/composer.dart`:
/// Lays out `[text, leading, footer, trailing]` smoothly between one row (t=0) and
/// two rows (t=1) WITHOUT ever reparenting or unmounting the `text` editor!
class _ComposerRows extends MultiChildRenderObjectWidget {
  _ComposerRows({
    required this.open,
    this.onRestWidthChanged,
    required Widget text,
    required Widget leading,
    required Widget footer,
    required Widget trailing,
  }) : super(children: [text, leading, footer, trailing]);

  final Animation<double> open;
  final ValueChanged<double>? onRestWidthChanged;

  @override
  RenderObject createRenderObject(BuildContext context) =>
      _RenderComposerRows(open, onRestWidthChanged);

  @override
  void updateRenderObject(
      BuildContext context, _RenderComposerRows renderObject) {
    renderObject
      ..open = open
      ..onRestWidthChanged = onRestWidthChanged;
  }
}

class _ComposerRowsParentData extends ContainerBoxParentData<RenderBox> {}

class _RenderComposerRows extends RenderBox
    with
        ContainerRenderObjectMixin<RenderBox, _ComposerRowsParentData>,
        RenderBoxContainerDefaultsMixin<RenderBox, _ComposerRowsParentData> {
  _RenderComposerRows(this._open, this.onRestWidthChanged);

  ValueChanged<double>? onRestWidthChanged;

  static const _gap = 8.0;
  static const _rowGap = _composerKeyGap;
  static const _inset = 8.0;
  static const _rows = 2.0;

  Animation<double> _open;
  set open(Animation<double> value) {
    if (identical(value, _open)) return;
    if (attached) _open.removeListener(markNeedsLayout);
    _open = value;
    if (attached) _open.addListener(markNeedsLayout);
    markNeedsLayout();
  }

  @override
  void attach(PipelineOwner owner) {
    super.attach(owner);
    _open.addListener(markNeedsLayout);
  }

  @override
  void detach() {
    _open.removeListener(markNeedsLayout);
    super.detach();
  }

  @override
  void setupParentData(RenderBox child) {
    if (child.parentData is! _ComposerRowsParentData)
      child.parentData = _ComposerRowsParentData();
  }

  bool get _footerLive => _open.value > 0.5;

  double _restWidth(double width, double leading, double trailing) => math.max(
      0.0, width - (leading > 0 ? leading + _gap : 0) - _gap - trailing);

  double _textWidth(double width, double leading, double trailing) {
    final rest = _restWidth(width, leading, trailing);
    return math.max(0.0,
        ui.lerpDouble(rest, math.max(0.0, width - 2 * _inset), _open.value)!);
  }

  Size _measure(BoxConstraints constraints, ChildLayouter layoutChild) {
    final [text, leading, footer, trailing] = getChildrenAsList();
    final width = constraints.maxWidth;
    final loose = BoxConstraints(maxWidth: width);
    final lead = layoutChild(leading, loose);
    final trail = layoutChild(trailing, loose);
    final foot = layoutChild(
      footer,
      BoxConstraints(
          maxWidth:
              math.max(0.0, width - lead.width - trail.width - 2 * _rowGap)),
    );
    final field = layoutChild(
        text,
        BoxConstraints.tightFor(
            width: _textWidth(width, lead.width, trail.width)));
    final keys = math.max(math.max(lead.height, trail.height), foot.height);
    final height = ui.lerpDouble(math.max(field.height, keys),
        field.height + _rows + keys, _open.value)!;
    return constraints.constrain(Size(width, height));
  }

  @override
  Size computeDryLayout(covariant BoxConstraints constraints) =>
      _measure(constraints, ChildLayoutHelper.dryLayoutChild);

  @override
  void performLayout() {
    size = _measure(constraints, ChildLayoutHelper.layoutChild);
    final [text, leading, footer, trailing] = getChildrenAsList();
    onRestWidthChanged
        ?.call(_restWidth(size.width, leading.size.width, trailing.size.width));
    final t = _open.value;
    void place(RenderBox child, double x, double y) =>
        (child.parentData! as _ComposerRowsParentData).offset = Offset(x, y);
    final restX = leading.size.width > 0 ? leading.size.width + _gap : 0.0;
    final keys = math.max(math.max(leading.size.height, trailing.size.height),
        footer.size.height);
    final restTop = math.max(
        0.0, (math.max(text.size.height, keys) - text.size.height) / 2);
    place(
        text, ui.lerpDouble(restX, _inset, t)!, ui.lerpDouble(restTop, 0, t)!);
    double centred(RenderBox child) =>
        size.height - keys + (keys - child.size.height) / 2;
    place(leading, 0, centred(leading));
    place(footer, leading.size.width + _rowGap, centred(footer));
    place(trailing, size.width - trailing.size.width, centred(trailing));
  }

  @override
  void paint(PaintingContext context, Offset offset) {
    final footer = childAfter(childAfter(firstChild!)!);
    for (final child in getChildrenAsList()) {
      if (child == footer && _open.value == 0) continue;
      context.paintChild(child,
          (child.parentData! as _ComposerRowsParentData).offset + offset);
    }
  }

  @override
  bool hitTestChildren(BoxHitTestResult result, {required Offset position}) {
    final footer = childAfter(childAfter(firstChild!)!);
    for (final child in getChildrenAsList().reversed) {
      if (child == footer && !_footerLive) continue;
      final hit = result.addWithPaintOffset(
        offset: (child.parentData! as _ComposerRowsParentData).offset,
        position: position,
        hitTest: (result, transformed) =>
            child.hitTest(result, position: transformed),
      );
      if (hit) return true;
    }
    return false;
  }

  @override
  void visitChildrenForSemantics(RenderObjectVisitor visitor) {
    final footer = childAfter(childAfter(firstChild!)!);
    for (final child in getChildrenAsList()) {
      if (child != footer || _footerLive) visitor(child);
    }
  }
}

int _imageBytes(String encoded) =>
    (encoded.length ~/ 4) * 3 -
    (encoded.endsWith('==')
        ? 2
        : encoded.endsWith('=')
            ? 1
            : 0);

class _AttachmentStrip extends StatelessWidget {
  const _AttachmentStrip(
      {required this.files,
      required this.hover,
      required this.busy,
      required this.reading,
      required this.onRemove});
  final List<Map<String, String>> files;
  final bool hover, busy, reading;
  final ValueChanged<int> onRemove;
  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    return Container(
      key: const ValueKey('composer-attachments'),
      height: 68,
      margin: const EdgeInsets.only(bottom: 6),
      padding: const EdgeInsets.symmetric(horizontal: 12, vertical: 7),
      decoration: BoxDecoration(
          borderRadius: BorderRadius.circular(17),
          color: scheme.surface.withValues(alpha: .94),
          border: Border.all(
              color: hover
                  ? scheme.primary
                  : scheme.outlineVariant.withValues(alpha: .5))),
      child: hover || reading
          ? Center(child: Text(hover ? '松开添加图片' : '正在处理图片…'))
          : ListView.separated(
              scrollDirection: Axis.horizontal,
              itemCount: files.length,
              separatorBuilder: (_, i) => const SizedBox(width: 8),
              itemBuilder: (context, i) {
                final data = base64Decode(files[i]['data']!);
                return SizedBox(
                    width: 78,
                    child: Stack(children: [
                      Positioned.fill(
                          child: InkWell(
                              onTap: () => showDialog<void>(
                                  context: context,
                                  builder: (ctx) => Dialog(
                                      constraints:
                                          const BoxConstraints(maxWidth: 1400),
                                      insetPadding: const EdgeInsets.all(32),
                                      clipBehavior: Clip.antiAlias,
                                      child: Stack(children: [
                                        Positioned.fill(
                                            child: InteractiveViewer(
                                                maxScale: 6,
                                                child: Image.memory(data,
                                                    fit: BoxFit.contain))),
                                        Positioned(
                                            top: 10,
                                            right: 10,
                                            child: IconButton.filledTonal(
                                                tooltip: '关闭',
                                                icon: const Icon(Icons.close),
                                                onPressed: () =>
                                                    Navigator.pop(ctx))),
                                      ]))),
                              child: ClipRRect(
                                  borderRadius: BorderRadius.circular(10),
                                  child: Image.memory(data,
                                      cacheWidth: 200,
                                      fit: BoxFit.cover,
                                      semanticLabel: '预览图片 ${i + 1}')))),
                      Positioned(
                          top: 0,
                          right: 0,
                          child: IconButton.filled(
                              tooltip: '移除图片 ${i + 1}',
                              onPressed: busy ? null : () => onRemove(i),
                              style: IconButton.styleFrom(
                                  backgroundColor: Colors.black54,
                                  foregroundColor: Colors.white,
                                  minimumSize: const Size.square(23),
                                  padding: EdgeInsets.zero,
                                  tapTargetSize:
                                      MaterialTapTargetSize.shrinkWrap),
                              icon: const Icon(Icons.close, size: 15))),
                    ]));
              }),
    );
  }
}

class _ComposerPlusMenu extends StatelessWidget {
  const _ComposerPlusMenu({
    required this.hasDraft,
    required this.onSelected,
  });

  final bool hasDraft;
  final ValueChanged<_ComposerMenuAction> onSelected;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final scheme = theme.colorScheme;
    final dark = theme.brightness == Brightness.dark;
    final fill = scheme.onSurface.withValues(alpha: dark ? 0.09 : 0.06);
    final surfaces = DshSurfaces.of(context);

    return PopupMenuButton<_ComposerMenuAction>(
      key: const ValueKey('composer-plus-btn'),
      tooltip: '会话操作',
      offset: const Offset(0, -226),
      shape: RoundedSuperellipseBorder(
        borderRadius: AppShape.radiusMd,
        side: BorderSide(color: surfaces.sheet.hairline, width: 0.5),
      ),
      color: surfaces.sheet.fallbackFill,
      elevation: 6,
      onSelected: onSelected,
      itemBuilder: (context) => [
        const PopupMenuItem<_ComposerMenuAction>(
          key: ValueKey('composer-pick-image'),
          value: _ComposerMenuAction.image,
          child: Row(children: [
            Icon(Icons.add_photo_alternate_outlined, size: 17),
            SizedBox(width: 10),
            Text('添加图片'),
            SizedBox(width: 16),
            Text('Ctrl+V', style: TextStyle(fontSize: 12)),
          ]),
        ),
        const PopupMenuItem<_ComposerMenuAction>(
          value: _ComposerMenuAction.refresh,
          child: Row(
            children: [
              Icon(AppIcons.refresh, size: 16),
              SizedBox(width: 10),
              Text('刷新当前会话'),
            ],
          ),
        ),
        const PopupMenuItem<_ComposerMenuAction>(
          value: _ComposerMenuAction.openApp,
          child: Row(
            children: [
              Icon(AppIcons.launch, size: 16),
              SizedBox(width: 10),
              Text('在原软件中打开'),
            ],
          ),
        ),
        const PopupMenuItem<_ComposerMenuAction>(
          value: _ComposerMenuAction.copyMeta,
          child: Row(
            children: [
              Icon(AppIcons.copy, size: 16),
              SizedBox(width: 10),
              Text('复制会话 ID 与工作区'),
            ],
          ),
        ),
        PopupMenuItem<_ComposerMenuAction>(
          value: _ComposerMenuAction.clearDraft,
          enabled: hasDraft,
          child: const Row(
            children: [
              Icon(AppIcons.clearDraft, size: 16),
              SizedBox(width: 10),
              Text('清空当前草稿'),
            ],
          ),
        ),
      ],
      child: Semantics(
        button: true,
        label: '会话操作菜单',
        child: MouseRegion(
          cursor: SystemMouseCursors.click,
          child: DecoratedBox(
            decoration: BoxDecoration(color: fill, shape: BoxShape.circle),
            child: SizedBox.square(
              dimension: _composerKeySize,
              child: Icon(AppIcons.add, size: 20, color: scheme.onSurface),
            ),
          ),
        ),
      ),
    );
  }
}

class _ComposerPrimaryButton extends StatefulWidget {
  const _ComposerPrimaryButton({
    required this.showStop,
    required this.busy,
    required this.enabled,
    required this.tooltip,
    required this.onPressed,
  });

  final bool showStop;
  final bool busy;
  final bool enabled;
  final String tooltip;
  final VoidCallback? onPressed;

  @override
  State<_ComposerPrimaryButton> createState() => _ComposerPrimaryButtonState();
}

class _ComposerPrimaryButtonState extends State<_ComposerPrimaryButton> {
  bool _pressed = false;

  @override
  Widget build(BuildContext context) {
    final scheme = Theme.of(context).colorScheme;
    final active = widget.enabled || widget.busy;
    final bg =
        active ? scheme.primary : scheme.onSurface.withValues(alpha: 0.12);
    final fg =
        active ? scheme.onPrimary : scheme.onSurface.withValues(alpha: 0.38);

    final button = Semantics(
      button: true,
      enabled: widget.enabled && !widget.busy,
      label: widget.tooltip,
      child: MouseRegion(
        cursor: widget.enabled && !widget.busy
            ? SystemMouseCursors.click
            : SystemMouseCursors.basic,
        child: GestureDetector(
          key: const ValueKey('composer-primary-btn'),
          onTap: widget.enabled && !widget.busy ? widget.onPressed : null,
          onTapDown: widget.enabled && !widget.busy
              ? (_) => setState(() => _pressed = true)
              : null,
          onTapUp: widget.enabled && !widget.busy
              ? (_) => setState(() => _pressed = false)
              : null,
          onTapCancel: () => setState(() => _pressed = false),
          child: AnimatedScale(
            scale: _pressed ? 0.92 : 1.0,
            duration: AppMotion.of(context, AppMotion.press),
            curve: AppMotion.std,
            child: AnimatedContainer(
              duration: AppMotion.of(context, AppMotion.quick),
              width: _composerKeySize,
              height: _composerKeySize,
              decoration: BoxDecoration(color: bg, shape: BoxShape.circle),
              child: Center(
                child: widget.busy
                    ? SizedBox.square(
                        dimension: 15,
                        child: CircularProgressIndicator(
                            strokeWidth: 2, color: fg),
                      )
                    : Icon(
                        widget.showStop
                            ? AppIcons.stopGenerating
                            : AppIcons.send,
                        size: widget.showStop ? 18 : 20,
                        color: fg,
                      ),
              ),
            ),
          ),
        ),
      ),
    );

    return Tooltip(
      message: widget.tooltip,
      waitDuration: const Duration(milliseconds: 400),
      child: button,
    );
  }
}

class _ComposerFeedbackPill extends StatelessWidget {
  const _ComposerFeedbackPill({
    super.key,
    required this.text,
    required this.isError,
    required this.onDismiss,
  });

  final String text;
  final bool isError;
  final VoidCallback onDismiss;

  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context);
    final colors = DshColors.of(context);
    final surfaces = DshSurfaces.of(context);
    final dark = theme.brightness == Brightness.dark;
    final tint = isError ? colors.danger : theme.colorScheme.primary;
    final style = surfaces.card.copyWith(
      fill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.22 : 0.11),
          surfaces.chrome.fallbackFill),
      fallbackFill: Color.alphaBlend(tint.withValues(alpha: dark ? 0.22 : 0.11),
          surfaces.chrome.fallbackFill),
      hairline: tint.withValues(alpha: dark ? 0.36 : 0.28),
    );

    return GlassSurface(
      tier: GlassTier.card,
      borderRadius: AppShape.radiusMd,
      style: style,
      padding: const EdgeInsets.fromLTRB(12, 8, 8, 8),
      child: Row(
        children: [
          Icon(isError ? AppIcons.failed : AppIcons.info,
              size: 15, color: tint),
          const SizedBox(width: 8),
          Expanded(
            child: Text(
              text,
              maxLines: 2,
              overflow: TextOverflow.ellipsis,
              style: theme.textTheme.bodySmall?.copyWith(
                color: theme.colorScheme.onSurface,
                fontSize: 12.5,
                height: 1.35,
              ),
            ),
          ),
          const SizedBox(width: 4),
          IconButton(
            key: const ValueKey('composer-feedback-dismiss'),
            onPressed: onDismiss,
            visualDensity: VisualDensity.compact,
            padding: EdgeInsets.zero,
            constraints: const BoxConstraints.tightFor(width: 24, height: 24),
            icon: Icon(AppIcons.close, size: 14, color: colors.textTertiary),
            tooltip: '关闭提示',
          ),
        ],
      ),
    );
  }
}
