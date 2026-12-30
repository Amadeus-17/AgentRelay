// AgentRelay reply reader. OpenCode's desktop timeline informed the separate
// prose, code and table layouts. Native Flutter widgets only, no HTML execution.
import 'dart:convert';
import 'dart:math' as math;
import 'package:flutter/gestures.dart';
import 'package:flutter/material.dart';
import 'package:markdown/markdown.dart' as md;

import '../state/workbench_controller.dart';
import '../theme/theme.dart';

class ReplyMarkdown extends StatefulWidget {
  const ReplyMarkdown(
      {super.key, required this.text, required this.controller});
  final String text;
  final WorkbenchController controller;
  @override
  State<ReplyMarkdown> createState() => _ReplyMarkdownState();
}

class _ReplyMarkdownState extends State<ReplyMarkdown> {
  late List<md.Node> document;
  final links = <String, TapGestureRecognizer>{};

  @override
  void initState() {
    super.initState();
    _parse();
  }

  @override
  void didUpdateWidget(ReplyMarkdown oldWidget) {
    super.didUpdateWidget(oldWidget);
    if (oldWidget.text != widget.text) _parse();
  }

  void _parse() {
    _disposeLinks();
    try {
      final parser = md.Document(
          encodeHtml: false, extensionSet: md.ExtensionSet.gitHubFlavored);
      document = parser.parseLines(const LineSplitter().convert(widget.text));
    } on Object {
      document = [md.Text(widget.text)];
    }
  }

  void _disposeLinks() {
    for (final link in links.values) {
      link.dispose();
    }
    links.clear();
  }

  @override
  void dispose() {
    _disposeLinks();
    super.dispose();
  }

  Future<void> _copy(String value) async {
    final result = await widget.controller.copyText(value);
    if (!mounted) return;
    ScaffoldMessenger.maybeOf(context)?.showSnackBar(SnackBar(
      duration: const Duration(seconds: 2),
      content: Text(result.ok ? '已复制' : result.error ?? '复制失败，请手动选择。'),
    ));
  }

  Future<void> _showLink(String url) async {
    final uri = Uri.tryParse(url);
    final web = uri != null &&
        uri.scheme == 'https' &&
        uri.hasAuthority &&
        uri.host.isNotEmpty &&
        uri.userInfo.isEmpty;
    final local =
        RegExp(r'^(?:/?[a-zA-Z]:[/\\]|file:|/|\.{1,2}/)').hasMatch(url);
    String visible = url;
    if (local) {
      try {
        visible = Uri.decodeFull(url);
      } on FormatException {
        visible = url;
      }
    }
    final choice = await showDialog<String>(
        context: context,
        builder: (context) => AlertDialog(
              title: Text(local ? '文件位置' : '链接地址'),
              content: SingleChildScrollView(child: SelectableText(visible)),
              actions: [
                TextButton(
                    onPressed: () => Navigator.pop(context),
                    child: const Text('关闭')),
                TextButton(
                    onPressed: () => Navigator.pop(context, 'copy'),
                    child: Text(local ? '复制路径' : '复制链接')),
                if (web)
                  FilledButton(
                      onPressed: () => Navigator.pop(context, 'visit'),
                      child: const Text('在浏览器打开')),
              ],
            ));
    if (!mounted) return;
    if (choice == 'copy') await _copy(visible);
    if (choice == 'visit' && web) {
      final result = await widget.controller.openExternal(url);
      if (mounted && !result.ok)
        ScaffoldMessenger.maybeOf(context)
            ?.showSnackBar(SnackBar(content: Text(result.error ?? '无法打开链接')));
    }
  }

  ColorScheme get scheme => Theme.of(context).colorScheme;
  TextStyle get prose => Theme.of(context).textTheme.bodyLarge!.copyWith(
      fontSize: 16,
      height: 1.68,
      color: scheme.onSurface,
      fontFamilyFallback: AppType.sansFallback);

  List<InlineSpan> _spans(List<md.Node> nodes,
      {TextStyle? style, String? href, int depth = 0}) {
    final parts = <InlineSpan>[];
    void words(String text, {TextStyle? override}) {
      if (text.isEmpty) return;
      final click = href == null
          ? null
          : links.putIfAbsent(href,
              () => TapGestureRecognizer()..onTap = () => _showLink(href));
      final base = override ?? style;
      final hasLink = href != null;
      final face = hasLink
          ? (base ?? const TextStyle()).copyWith(
              color: scheme.primary,
              decoration: TextDecoration.underline,
              decorationColor: scheme.primary.withValues(alpha: .6))
          : base;
      void emit(String text, TextStyle? format) {
        if (text.isNotEmpty)
          parts.add(TextSpan(
              text: text,
              style: format,
              recognizer: click,
              mouseCursor: hasLink ? SystemMouseCursors.click : null));
      }

      int at = 0;
      for (final hit in RegExp('[✅❌⚠✔🟢🔴]', unicode: true).allMatches(text)) {
        emit(text.substring(at, hit.start), face);
        final symbol = hit.group(0)!;
        final color = switch (symbol) {
          '✅' || '✔' || '🟢' => DshColors.of(context).success,
          '❌' || '🔴' => scheme.error,
          _ => DshColors.of(context).warning
        };
        emit(
            symbol,
            (face ?? const TextStyle())
                .copyWith(color: color, fontFamily: 'NotoEmoji'));
        at = hit.end;
      }
      emit(text.substring(at), face);
    }

    for (final node in nodes) {
      if (node is! md.Element || depth >= 18) {
        words(node.textContent);
        continue;
      }
      var nested = style ?? const TextStyle();
      String? target = href;
      switch (node.tag) {
        case 'strong':
          nested = nested.copyWith(fontWeight: FontWeight.w700);
        case 'em':
          nested = nested.copyWith(fontStyle: FontStyle.italic);
        case 'del':
          nested = nested.copyWith(decoration: TextDecoration.lineThrough);
        case 'br':
          words('\n');
          continue;
        case 'code':
          words(node.textContent,
              override: AppType.mono(
                      size: 14.2,
                      height: 1.57,
                      color: scheme.onSurface,
                      weight: nested.fontWeight)
                  .copyWith(
                      backgroundColor: scheme.primary.withValues(alpha: .10)));
          continue;
        case 'a':
          target = node.attributes['href'];
          if (target != null &&
              (target.isEmpty ||
                  target.length > 2048 ||
                  RegExp(r'^(javascript|data|vbscript):', caseSensitive: false)
                      .hasMatch(target))) target = null;
        case 'img':
          // Render an inert label. Never auto-fetch external or local image URLs.
          words(node.attributes['alt']?.isNotEmpty == true
              ? '[图片 · ${node.attributes['alt']}]'
              : '[图片]');
          continue;
        case 'input':
          words(node.attributes.containsKey('checked') ? '☑  ' : '☐  ');
          continue;
      }
      parts.addAll(_spans(node.children ?? const [],
          style: nested, href: target, depth: depth + 1));
    }
    return parts;
  }

  Widget _rich(List<md.Node> nodes, [TextStyle? face]) {
    final style = face ?? prose;
    return Text.rich(TextSpan(children: _spans(nodes)),
        style: style, softWrap: true);
  }

  Widget _paragraphs(List<md.Node> nodes, [int depth = 0]) {
    if (depth > 12)
      return Text(nodes.map((n) => n.textContent).join('\n'), style: prose);
    final children = <Widget>[];
    final inline = <md.Node>[];
    void add(Widget item, {double? gap}) {
      if (children.isNotEmpty)
        children.add(SizedBox(height: gap ?? (depth == 0 ? 12 : 6)));
      children.add(item);
    }

    void flush() {
      if (inline.isNotEmpty) {
        add(_rich(inline));
        inline.clear();
      }
    }

    for (final node in nodes) {
      if (node is! md.Element) {
        inline.add(node);
        continue;
      }
      final content = node.children ?? const <md.Node>[];
      final tag = node.tag;
      if (!const {
        'p',
        'h1',
        'h2',
        'h3',
        'h4',
        'h5',
        'h6',
        'hr',
        'ul',
        'ol',
        'table',
        'blockquote',
        'pre'
      }.contains(tag)) {
        inline.add(node);
        continue;
      }
      flush();
      switch (tag) {
        case 'p':
          add(_rich(content));
        case 'hr':
          add(Divider(height: 1, thickness: 1, color: scheme.outlineVariant));
        case 'ul':
        case 'ol':
          int number = int.tryParse(node.attributes['start'] ?? '1') ?? 1;
          final items = <Widget>[];
          for (final element in content.whereType<md.Element>()) {
            if (element.tag != 'li') continue;
            final body = element.children ?? const <md.Node>[];
            final hasMarker = RegExp(r'^(?:✅|❌|✔|☑|☐|⚠)')
                .hasMatch(element.textContent.trimLeft());
            if (items.isNotEmpty) items.add(const SizedBox(height: 6));
            items.add(
                Row(crossAxisAlignment: CrossAxisAlignment.start, children: [
              if (tag == 'ol' || !hasMarker)
                Padding(
                    padding: const EdgeInsets.only(right: 9, left: 2),
                    child: Text(tag == 'ol' ? '${number++}.' : '•',
                        style: prose.copyWith(color: scheme.onSurfaceVariant))),
              Expanded(child: _paragraphs(body, depth + 1))
            ]));
          }
          add(Column(
              crossAxisAlignment: CrossAxisAlignment.stretch, children: items));
        case 'blockquote':
          add(Container(
              decoration: BoxDecoration(
                  border: Border(
                      left: BorderSide(
                          width: 3,
                          color: scheme.primary.withValues(alpha: .45)))),
              padding: const EdgeInsets.only(left: 14),
              child: _paragraphs(content, depth + 1)));
        case 'pre':
          final nodeCode = content.whereType<md.Element>().firstOrNull;
          final language =
              nodeCode?.attributes['class']?.replaceFirst('language-', '') ??
                  '';
          add(_CodePanel(
              text: node.textContent.replaceFirst(RegExp(r'\n$'), ''),
              language: language,
              copy: _copy));
        case 'table':
          add(_table(content));
        default:
          final level = int.parse(tag[1]);
          add(
              _rich(
                  content,
                  prose.copyWith(
                      height: 1.42,
                      fontWeight: FontWeight.w700,
                      fontSize: switch (level) {
                        1 => 24,
                        2 => 21,
                        3 => 18,
                        _ => 16
                      })),
              gap: 20);
      }
    }
    flush();
    return Column(
        crossAxisAlignment: CrossAxisAlignment.stretch,
        mainAxisSize: MainAxisSize.min,
        children: children);
  }

  Widget _table(List<md.Node> nodes) {
    final rows = <List<md.Element>>[];
    for (final section in nodes.whereType<md.Element>()) {
      for (final row
          in (section.children ?? const <md.Node>[]).whereType<md.Element>()) {
        final cells = (row.children ?? const <md.Node>[])
            .whereType<md.Element>()
            .toList();
        if (cells.isNotEmpty) rows.add(cells);
      }
    }
    if (rows.isEmpty) return _rich(nodes);
    final cols = rows.first.length;
    final line =
        BorderSide(color: scheme.outlineVariant.withValues(alpha: .64));
    final outer = scheme.surface.withValues(alpha: .62);
    return LayoutBuilder(builder: (context, box) {
      final width = math.max(box.maxWidth - 2, cols * 124.0);
      return DecoratedBox(
          decoration: BoxDecoration(
              color: outer,
              border: Border.fromBorderSide(line),
              borderRadius: BorderRadius.circular(12)),
          child: Padding(
              padding: const EdgeInsets.all(1),
              child: ClipRRect(
                  borderRadius: BorderRadius.circular(11),
                  child: _Horizontal(
                      child: SizedBox(
                          width: width,
                          child: Table(
                            border: TableBorder(
                                horizontalInside: line, verticalInside: line),
                            defaultVerticalAlignment:
                                TableCellVerticalAlignment.middle,
                            children: [
                              for (final row in rows)
                                TableRow(
                                  decoration: BoxDecoration(
                                      color: row == rows.first
                                          ? scheme.primary
                                              .withValues(alpha: .08)
                                          : null),
                                  children: [
                                    for (var i = 0; i < cols; i++)
                                      Padding(
                                          padding: const EdgeInsets.fromLTRB(
                                              12, 9, 12, 9),
                                          child: i >= row.length
                                              ? const SizedBox.shrink()
                                              : Align(
                                                  alignment: switch (row[i]
                                                      .attributes['style']) {
                                                    'text-align: right;' =>
                                                      Alignment.centerRight,
                                                    'text-align: center;' =>
                                                      Alignment.center,
                                                    _ => Alignment.centerLeft
                                                  },
                                                  child: _rich(
                                                      row[i].children ??
                                                          const [],
                                                      prose.copyWith(
                                                          fontSize: 14,
                                                          height: 1.5,
                                                          fontWeight: row ==
                                                                  rows.first
                                                              ? FontWeight.w600
                                                              : FontWeight
                                                                  .w400))))
                                  ],
                                )
                            ],
                          ))))));
    });
  }

  @override
  Widget build(BuildContext context) =>
      SelectionArea(child: _paragraphs(document));
}

class _Horizontal extends StatefulWidget {
  const _Horizontal({required this.child});
  final Widget child;
  @override
  State<_Horizontal> createState() => _HorizontalState();
}

class _HorizontalState extends State<_Horizontal> {
  final controller = ScrollController();
  @override
  void dispose() {
    controller.dispose();
    super.dispose();
  }

  @override
  Widget build(BuildContext context) => Scrollbar(
      controller: controller,
      thumbVisibility: true,
      child: SingleChildScrollView(
          controller: controller,
          scrollDirection: Axis.horizontal,
          child: widget.child));
}

class _CodePanel extends StatefulWidget {
  const _CodePanel(
      {required this.text, required this.language, required this.copy});
  final String text, language;
  final Future<void> Function(String) copy;
  @override
  State<_CodePanel> createState() => _CodePanelState();
}

class _CodePanelState extends State<_CodePanel> {
  bool wrap = false;
  @override
  Widget build(BuildContext context) {
    final theme = Theme.of(context), scheme = theme.colorScheme;
    final code = Text(widget.text,
        style: AppType.mono(size: 13.5, color: scheme.onSurface),
        softWrap: wrap);
    return DecoratedBox(
        decoration: BoxDecoration(
            borderRadius: BorderRadius.circular(14),
            color: scheme.surface.withValues(alpha: .8),
            border: Border.all(
                color: scheme.outlineVariant.withValues(alpha: .72))),
        child:
            Column(crossAxisAlignment: CrossAxisAlignment.stretch, children: [
          Padding(
              padding: const EdgeInsets.only(left: 14, right: 4),
              child: Row(children: [
                Expanded(
                    child: Text(
                        widget.language.isEmpty ? '代码' : widget.language,
                        style: theme.textTheme.labelMedium
                            ?.copyWith(color: scheme.onSurfaceVariant),
                        maxLines: 1,
                        overflow: TextOverflow.ellipsis)),
                IconButton(
                    icon: Icon(Icons.wrap_text_rounded,
                        size: 17, color: wrap ? scheme.primary : null),
                    tooltip: wrap ? '取消折行' : '自动折行',
                    onPressed: () => setState(() => wrap = !wrap)),
                IconButton(
                    icon: const Icon(Icons.copy_rounded, size: 16),
                    tooltip: '复制代码',
                    onPressed: () => widget.copy(widget.text)),
              ])),
          Divider(height: 1, color: scheme.outlineVariant),
          Padding(
              padding: const EdgeInsets.all(14),
              child: wrap ? code : _Horizontal(child: code)),
        ]));
  }
}
