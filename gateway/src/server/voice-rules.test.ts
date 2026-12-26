import { expect, it } from 'vitest';
import { cleanVoiceFillers, verifyRewriteFidelity, stripRewritePrefix } from './voice-rules.js';

it('removes standalone fillers without deleting nouns, stutters or path contents', () => {
  expect(cleanVoiceFillers('嗯，那个，啊，额，哦，呃，就是说，然后呢，对吧，怎么说呢，检查这个这个UI。')).toBe('检查这个 UI。');
  expect(cleanVoiceFillers('先检查，嗯，再改，就是就是那个那个文件。')).toBe('先检查，再改，就是那个文件。');
  expect(cleanVoiceFillers(' 额度，那个项目，哦姆，啊哈，Codex  v0.6.49，端口8080。')).toBe('额度，那个项目，哦姆，啊哈，Codex v0.6.49，端口 8080。');
  expect(cleanVoiceFillers(String.raw`嗯，保留 D:\app\这个这个\X2.kt 和 /tmp/那个那个/b.ts`))
    .toBe(String.raw`保留 D:\app\这个这个\X2.kt 和 /tmp/那个那个/b.ts`);
  expect(cleanVoiceFillers('嗯，啊。')).toBe('');
});

it('removes inline fillers and applies domain hotwords while preserving real quota words', () => {
  const realUtterance = '呃，现在还有一个bug，就是呃这个呃全部对话的时候，那个风群开起来的很多NT gravity对话也会显示在这个里面。但是这个其实是呃没有用的，我要求把这个东西全删掉。';
  const cleaned = cleanVoiceFillers(realUtterance);
  expect(cleaned).toBe('现在还有一个 bug，全部对话的时候，蜂群开起来的很多 Antigravity 对话也会显示在这个里面。但是这个其实是没有用的，我要求把这个东西全删掉。');
  expect(cleanVoiceFillers('帮我看下 5 小时限额和周额度，顺便查一下扣的克斯和 cloud code 的 api。'))
    .toBe('帮我看下 5 小时限额和周额度，顺便查一下 Codex 和 Claude Code 的 API。');
  expect(cleanVoiceFillers('测试自定义词条小蚂蚁', [{ from: '小蚂蚁', to: 'Antigravity' }]))
    .toBe('测试自定义词条 Antigravity');
});

it('checks multiplicities, identifiers, ports, paths, empty and conversational results', () => {
  const original = '检查 Codex v0.6.49 端口 8080 和 /app/UI.ts 的 API。';
  expect(verifyRewriteFidelity(original, original.replace('Codex', 'codex'))).toEqual({ ok: true });
  for (const candidate of ['', '好的，改写如下：' + original, original + ' 8080', original + ' SDK',
    original.replace('8080', '80'), original.replace('0.6.49', '0.6.48'), original.replace('API', 'AP'),
    original.replace('UI.ts', 'ui.ts'), original + '很长'.repeat(30)]) {
    expect(verifyRewriteFidelity(original, candidate).ok).toBe(false);
  }
  expect(stripRewritePrefix('好的，改写如下：' + original)).toBe(original);
  expect(verifyRewriteFidelity('甲'.repeat(20), '乙'.repeat(7)).ok).toBe(true);
  expect(verifyRewriteFidelity('甲'.repeat(20), '乙'.repeat(33)).ok).toBe(true);
});
