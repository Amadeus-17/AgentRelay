import { useEffect, useMemo, useRef, useState } from 'react';
import { ChoiceSheet } from './ChoiceSheet';
import { copyText } from './CopyButton';

/** Split text into selectable paragraphs while keeping fenced code blocks intact. */
export function splitTextBlocks(text: string): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  const lines = normalized.split('\n');
  const blocks: string[] = [];
  let buffer: string[] = [];
  let fenceChar = '';
  let fenceLen = 0;

  const flush = () => {
    const chunk = buffer.join('\n').trim();
    if (chunk) blocks.push(chunk);
    buffer = [];
  };

  for (const line of lines) {
    if (fenceChar) {
      buffer.push(line);
      const close = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (close.test(line)) {
        flush();
        fenceChar = '';
        fenceLen = 0;
      }
      continue;
    }
    const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (open) {
      flush();
      fenceChar = open[1][0];
      fenceLen = open[1].length;
      buffer.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    buffer.push(line);
  }
  flush();

  if (blocks.length === 1 && !/^ {0,3}(`{3,}|~{3,})/.test(blocks[0])) {
    const singleLines = blocks[0].split('\n').map(l => l.trimEnd()).filter(l => l.trim().length > 0);
    if (singleLines.length >= 2) return singleLines;
  }
  return blocks;
}

export function joinSelectedBlocks(blocks: string[], selected: ReadonlySet<number>): string {
  const ordered: string[] = [];
  for (let i = 0; i < blocks.length; i++) {
    if (selected.has(i)) ordered.push(blocks[i]);
  }
  return ordered.join('\n\n');
}

export function readContainedSelection(container: HTMLElement | null): string {
  if (!container || typeof window === 'undefined') return '';
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return '';
  const anchor = selection.anchorNode;
  const focus = selection.focusNode;
  if (!anchor || !focus) return '';
  if (!container.contains(anchor) || !container.contains(focus)) return '';
  return selection.toString().trim();
}

export function TextSelectSheet({ text, onClose, onInsertDraft }: {
  text: string;
  onClose: () => void;
  onInsertDraft?: (snippet: string) => void;
}) {
  const blocks = useMemo(() => splitTextBlocks(text), [text]);
  const [mode, setMode] = useState<'free' | 'blocks'>('free');
  const [selected, setSelected] = useState<Set<number>>(() => new Set());
  const [freeSelection, setFreeSelection] = useState('');
  const [status, setStatus] = useState<'idle' | 'copied' | 'failed'>('idle');
  const freeRef = useRef<HTMLDivElement>(null);
  const timer = useRef<number | undefined>(undefined);

  useEffect(() => () => window.clearTimeout(timer.current), []);

  useEffect(() => {
    if (mode !== 'free') {
      setFreeSelection('');
      return;
    }
    const sync = () => setFreeSelection(readContainedSelection(freeRef.current));
    document.addEventListener('selectionchange', sync);
    return () => document.removeEventListener('selectionchange', sync);
  }, [mode]);

  const hasPartial = mode === 'blocks' ? selected.size > 0 : freeSelection.length > 0;

  function toggleBlock(index: number) {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  async function handleCopy() {
    window.clearTimeout(timer.current);
    const live = mode === 'free' ? (readContainedSelection(freeRef.current) || freeSelection) : '';
    const payload = mode === 'blocks'
      ? (selected.size ? joinSelectedBlocks(blocks, selected) : text)
      : (live || text);
    const result = await copyText(payload).then(() => 'copied' as const, () => 'failed' as const);
    setStatus(result);
    timer.current = window.setTimeout(() => setStatus('idle'), 1800);
  }

  function handleInsert() {
    if (!onInsertDraft) return;
    const live = mode === 'free' ? (readContainedSelection(freeRef.current) || freeSelection) : '';
    const payload = mode === 'blocks'
      ? (selected.size ? joinSelectedBlocks(blocks, selected) : text)
      : (live || text);
    if (!payload.trim()) return;
    onInsertDraft(payload);
  }

  const primaryLabel = status === 'copied'
    ? (hasPartial ? '已复制选中内容' : '已复制全文')
    : status === 'failed'
      ? '复制失败，请重试'
      : mode === 'blocks'
        ? (selected.size ? `复制已选（${selected.size} 段）` : '复制全文')
        : (freeSelection ? `复制选中（${freeSelection.length} 字）` : '复制全文');

  return <ChoiceSheet title="自由选字" onClose={onClose}>
    <div className="dd-select-sheet-body">
      {blocks.length >= 2 && <div className="dd-use-seg dd-select-mode" role="group" aria-label="选字方式">
        <button type="button" aria-pressed={mode === 'free'} onClick={() => setMode('free')}>自由拖选</button>
        <button type="button" aria-pressed={mode === 'blocks'} onClick={() => setMode('blocks')}>按段点选</button>
      </div>}
      <div className="dd-select-hint">
        <span>{mode === 'free'
          ? (freeSelection ? `已选中 ${freeSelection.length} 字，点下方按钮直接复制` : '长按任意文字拖动选区（不弹键盘、不跳滚）')
          : (selected.size ? `已勾选 ${selected.size}/${blocks.length} 段` : '单手点选需要的段落，支持多选')}</span>
        {mode === 'blocks' && selected.size > 0 &&
          <button type="button" className="dd-select-clear" onClick={() => setSelected(new Set())}>清空</button>}
      </div>
      {mode === 'free'
        ? <div ref={freeRef} className="dd-select-free" aria-label="可选文本区域">{text}</div>
        : <div className="dd-select-blocks" role="group" aria-label="按段选择">
          {blocks.map((block, index) => <button key={index} type="button" className="dd-select-block"
            aria-pressed={selected.has(index)} onClick={() => toggleBlock(index)}>
            <span className="dd-select-check" aria-hidden="true">{selected.has(index) ? '✓' : index + 1}</span>
            <span className="dd-select-block-text">{block}</span>
          </button>)}
        </div>}
      <div className="dd-select-actions">
        {onInsertDraft && <button type="button" className="dd-select-secondary"
          onMouseDown={event => event.preventDefault()} onClick={handleInsert}>
          {hasPartial ? '选中填入输入框' : '填入输入框'}
        </button>}
        <button type="button" className="dd-select-primary"
          data-copied={status === 'copied' || undefined} data-failed={status === 'failed' || undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => void handleCopy()}>
          {primaryLabel}
        </button>
      </div>
    </div>
  </ChoiceSheet>;
}
