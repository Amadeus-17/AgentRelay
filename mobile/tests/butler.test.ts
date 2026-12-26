import { describe, expect, it } from 'vitest';
import { cleanTextForSpeech } from '../src/butler';

describe('cleanTextForSpeech', () => {
  it('strips code blocks, citations, and Windows file paths while preserving spoken Chinese summary', () => {
    const raw = '根据记录 [E1]，上次测试全部通过。\n```ts\nconst x = 1;\n```\n详情见 D:\\workspace\\a.ts';
    const cleaned = cleanTextForSpeech(raw);
    expect(cleaned).toContain('根据记录');
    expect(cleaned).toContain('代码片段请看屏幕');
    expect(cleaned).toContain('路径请看证据卡');
    expect(cleaned).not.toContain('[E1]');
    expect(cleaned).not.toContain('const x = 1');
  });
});
