import { describe, expect, it } from 'vitest';
import { joinSelectedBlocks, splitTextBlocks } from '../src/ui/TextSelectSheet';

describe('TextSelectSheet helpers', () => {
  it('splits multi-paragraph prose while keeping fenced code blocks intact', () => {
    const sample = [
      '第一段说明结论。',
      '',
      '```python',
      'def add(a, b):',
      '',
      '    return a + b',
      '```',
      '',
      '第三段总结结果。',
    ].join('\n');
    const blocks = splitTextBlocks(sample);
    expect(blocks).toEqual([
      '第一段说明结论。',
      '```python\ndef add(a, b):\n\n    return a + b\n```',
      '第三段总结结果。',
    ]);
  });

  it('splits dense single-block multi-line text into individual pickable lines', () => {
    const sample = '1. 第一条要点\n2. 第二条要点\n3. 第三条要点';
    expect(splitTextBlocks(sample)).toEqual(['1. 第一条要点', '2. 第二条要点', '3. 第三条要点']);
  });

  it('returns empty list for blank input', () => {
    expect(splitTextBlocks('   \n\t  ')).toEqual([]);
  });

  it('joins selected blocks in original order regardless of selection order', () => {
    const blocks = ['A', 'B', 'C', 'D'];
    const selected = new Set([3, 0, 2]);
    expect(joinSelectedBlocks(blocks, selected)).toBe('A\n\nC\n\nD');
  });
});
