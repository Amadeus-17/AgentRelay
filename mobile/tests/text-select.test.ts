import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const read = (file: string) => readFileSync(new URL('../src/ui/' + file, import.meta.url), 'utf8');

describe('Clean free text-selection sheet', () => {
  it('renders a distraction-free plain text area without extra copy/insert bottom bars', () => {
    const sheet = read('TextSelectSheet.tsx');
    expect(sheet).toContain('dd-select-free');
    expect(sheet).not.toContain('填入输入框');
    expect(sheet).not.toContain('复制已选');
    expect(sheet).not.toContain('按段点选');
  });

  it('removes the floating selection bar from ChatHistory while keeping the select button next to copy', () => {
    const history = read('ChatHistory.tsx');
    expect(history).not.toContain('dd-selection-bar');
    expect(history).not.toContain('复制已选');
    expect(history).not.toContain('填入输入框');
    expect(history).toContain('自由选字');
    expect(history).toContain('<CopyButton');
  });

  it('enables native selection on readable text and isolates surrounding controls', () => {
    const css = read('chat.css');
    expect(css).toContain('.dd-select-free');
    expect(css).toContain('user-select: text');
    expect(css).toContain('user-select: none');
    expect(css).not.toContain('.dd-selection-bar');
  });
});
