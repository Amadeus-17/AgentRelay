import assert from 'node:assert/strict';
import test from 'node:test';
import { antigravityConversationTitle, antigravityMessageProjection, antigravitySystemNote } from '../src/antigravity-text';

const timeMetadata = [
  '<ADDITIONAL_METADATA>',
  'The current local time is: 2026-12-02T03:57:53-05:00.',
  '</ADDITIONAL_METADATA>',
].join('\n');
const modelChange = [
  '<USER_SETTINGS_CHANGE>',
  'The user changed setting `Model Selection` from None to Claude Sonnet 5.5 (Medium).',
  "No need to comment on this change if the user doesn't ask about it.",
  '</USER_SETTINGS_CHANGE>',
].join('\n');

function envelope(body: string, metadata: string = timeMetadata) {
  return '<USER_REQUEST>\n' + body + '\n</USER_REQUEST>\n' + metadata;
}

test('shows the original multiline prompt and a concise model change from the host envelope', () => {
  const prompt = '只回复：收到\n第二行有 **Markdown** 和多余空格  ';
  const wire = envelope(prompt, timeMetadata + '\n' + modelChange).replaceAll('\n', '\r\n');
  assert.deepEqual(antigravityMessageProjection('user', wire), {
    text: prompt.replaceAll('\n', '\r\n'),
    model: 'Claude Sonnet 5.5 (Medium)',
  });
});

test('metadata-only rows have no user text and preserve only a verified model name', () => {
  assert.deepEqual(antigravityMessageProjection('user', timeMetadata), {});
  assert.deepEqual(antigravityMessageProjection('user', modelChange), { model: 'Claude Sonnet 5.5 (Medium)' });
  const otherSetting = '<USER_SETTINGS_CHANGE>\nThe user changed setting `Theme` from Light to Dark.\n</USER_SETTINGS_CHANGE>';
  assert.deepEqual(antigravityMessageProjection('user', otherSetting), {});
});

test('titles strip host framing from complete and clipped first-message fallbacks', () => {
  const wire = envelope('hello？', timeMetadata + '\n' + modelChange);
  assert.equal(antigravityConversationTitle(wire), 'hello？');
  assert.equal(antigravityConversationTitle(wire.slice(0, 120)), 'hello？');
  assert.equal(antigravityConversationTitle(wire.slice(0, 160)), 'hello？');
  assert.match(antigravityConversationTitle(envelope('长内容'.repeat(100)).slice(0, 120)), /^长内容/);
  assert.equal(antigravityConversationTitle(modelChange), 'Antigravity 会话');
  assert.equal(antigravityConversationTitle('核查实验数据'), '核查实验数据');
});

test('plain messages, assistant output, and literal XML or code retain their contents', () => {
  const literal = '<USER_REQUEST>\n示例 XML\n</USER_REQUEST>';
  const fenced = '```xml\n' + envelope('示例', timeMetadata) + '\n```';
  assert.deepEqual(antigravityMessageProjection('user', literal), { text: literal });
  assert.deepEqual(antigravityMessageProjection('user', fenced), { text: fenced });
  assert.deepEqual(antigravityMessageProjection('assistant', modelChange), { text: modelChange });
  assert.deepEqual(antigravityMessageProjection('user', '只回复：收到\n这是第二行'), { text: '只回复：收到\n这是第二行' });
  const literalMetadata = envelope('示例', '<ADDITIONAL_METADATA>\nThe current local time is: an example.\n</ADDITIONAL_METADATA>');
  assert.deepEqual(antigravityMessageProjection('user', literalMetadata), { text: literalMetadata });
});

test('server-projected notes accept only concise user-visible settings summaries', () => {
  const valid = '模型切换为 Claude Sonnet 5.5 (Medium)';
  assert.equal(antigravitySystemNote(valid), valid);
  assert.equal(antigravitySystemNote('已更新会话设置'), '已更新会话设置');
  assert.equal(antigravitySystemNote(modelChange), undefined);
  assert.equal(antigravitySystemNote(valid + '\nHidden metadata'), undefined);
  assert.equal(antigravitySystemNote('模型切换为 <USER_REQUEST>'), undefined);
});
