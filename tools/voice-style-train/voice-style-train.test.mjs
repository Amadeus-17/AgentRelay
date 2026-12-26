import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractCorpus, extractEntry, extractFromText, sanitizePrompt, pickExamples } from './extract_corpus.mjs';
import { buildDataset, buildFiles, oralVariants, sameEntities } from './build_paired_dataset.mjs';

test('脱敏、保留回环地址和路径后缀，整条排除高敏数据', () => {
  const result = sanitizePrompt(String.raw`@[附件] 目标 192.0.2.12 和 127.0.0.1 请同步 C:\Users\Example\docs 到 /home/demo/docs`);
  assert.equal(result, String.raw`目标 <IP> 和 127.0.0.1 请同步 <USER_HOME>\docs 到 <USER_HOME>/docs`);
  assert.equal(sanitizePrompt(String.raw`请同步 C:\Users\Example Name\docs`), String.raw`请同步 <USER_HOME>\docs`);
  assert.equal(sanitizePrompt('保持 /home/demo 到 /home/other 路径'), '保持 <USER_HOME> 到 <USER_HOME> 路径');
  assert.equal(sanitizePrompt('请检查 "token": 这个字段的含义'), null);
  assert.equal(sanitizePrompt('请核对 se\u200bcret 标记的用法'), null);
  for (const marker of ['sk-', 'ghp_', 'Bearer ', 'Password', 'passwd', 'Cookie', 'token=', 'secret', '-----BEGIN', 'HTTP_PROXY']) {
    assert.equal(sanitizePrompt('请帮我查看' + marker + '这个关键词'), null);
  }
});

test('拒绝粘贴内容、短回复、系统注入和超长文本', () => {
  for (const item of ['好的', '好的，确认继续执行', '选择第X种', '继续', '请重连', 'https://example.invalid/demo',
    '```js\n示例代码\n```', 'Traceback\none\ntwo\nthree', 'log\nat Object.run\nx\ny', 'Error:\n1\n2\n3', '长'.repeat(401),
    '上下文 <environment_context> 隐藏信息', '# AGENTS additional instructions']) assert.equal(sanitizePrompt(item), null);
  assert.equal(sanitizePrompt('<tag>用户界面重新设计', { codex: true }), null);
  assert.equal(extractFromText('meta<USER_REQUEST> 原文 </USER_REQUEST>extra'), '原文');
  assert.equal(extractFromText('没有标签的输入'), '没有标签的输入');
  assert.equal(extractEntry({ type: 'USER_INPUT', source: 'SYSTEM_SDK', content: '这是一条工具注入指令' }, 'antigravity'), undefined);
  assert.equal(sanitizePrompt('正文 <ADDITIONAL_METADATA>隐藏说明'), null);
});

test('文件级提取去重并生成可配对数据', async t => {
  const root = await mkdtemp(fileURLToPath(new URL('./fixture-', import.meta.url)));
  t.after(() => rm(root, { force: true, recursive: true }));
  const logs = join(root, 'session', '.system_generated', 'logs'), codexDir = join(root, 'codex'), out = join(root, 'out');
  await mkdir(logs, { recursive: true });
  await mkdir(join(codexDir, 'nested'), { recursive: true });
  const msg = '1、检查 Codex 入口，2、修复 UI 显示。';
  await writeFile(join(logs, 'transcript.jsonl'), JSON.stringify({ type: 'USER_INPUT', content: '<USER_REQUEST>' + msg + '</USER_REQUEST>' }));
  const entry = (text, role = 'user') => JSON.stringify({ type: 'response_item', payload: { type: 'message', role, content: [{ type: 'input_text', text }] } });
  await writeFile(join(codexDir, 'nested', 'a.jsonl'), [entry(msg.replace(' ', '   ')), entry('需要增加手机录音功能'), entry(msg, 'assistant'), 'bad'].join('\n'));
  const stats = await extractCorpus({ agDir: root, codexDir, out });
  assert.equal(stats.scanned, 5);
  assert.equal(stats.kept, 2);
  assert.equal(stats.filtered.duplicate, 1);
  assert.equal(stats.numberedRatio, 0.5);
  assert.equal(stats.mixedRatio, 0.5);
  assert.equal(JSON.parse(await readFile(join(out, 'style_examples.json'))).length, 2);
  assert.equal((await buildFiles({ out })).valSources, 1);
});

test('变体保留数字、编号、技术词、大小写敏感路径，口语变体互异', () => {
  const y = String.raw`1、检查 Codex v0.6.49 端口 8080，2、将 APK 放在 D:\Pkg\File.apk 和 /opt/Example/Ui。`;
  const oral = oralVariants(y);
  assert.ok([2, 3].includes(oral.length));
  assert.equal(new Set([y, ...oral]).size, oral.length + 1);
  for (const x of oral) {
    assert.ok(sameEntities(x, y));
    for (const value of ['v0.6.49', '8080', '1', '2', 'D:\\Pkg\\File.apk', '/opt/Example/Ui']) assert.ok(x.includes(value));
  }
  assert.match(oral[1], /第1点.*codex.*第2点.*apk/);
  for (const text of oralVariants('嗯，那个，检查一下 API。')) assert.doesNotMatch(text, /嗯|那个/);
});

const rows = Array.from({ length: 100 }, (_, i) => ({ id: 'case-' + i, text: '请检查第 ' + i + ' 个 UI 功能是否可用。', chars: 20 }));
test('可复现、15 个示例、按目标拆分且原样保真约 15%', () => {
  assert.equal(pickExamples(rows).length, 15);
  const a = buildDataset(rows);
  assert.deepEqual(a, buildDataset(rows, [], 42));
  assert.notDeepEqual(a.val, buildDataset(rows, [], 7).val);
  assert.equal(a.stats.valSources, 12);
  const ids = new Set(a.train.map(r => r.meta.sourceId));
  assert.equal(ids.size, 88);
  assert.ok(a.val.every(r => !ids.has(r.meta.sourceId)));
  assert.ok(Math.abs(a.stats.identityRows / (a.train.length + a.val.length) - 0.15) < 0.01);
  for (const row of a.train.concat(a.val)) {
    assert.deepEqual(row.messages.map(m => m.role), ['system', 'user', 'assistant']);
    assert.ok(sameEntities(row.messages[1].content, row.messages[2].content));
  }
});

test('真实反馈只放训练集，权重 3 倍，禁止泄漏与实体错配', () => {
  const feedback = { cleanedText: '看看第 8 个 ui 功能能不能用', finalText: rows[8].text };
  const { train, val } = buildDataset(rows, [feedback, { ...feedback, cleanedText: '检查 9' }]);
  const edits = train.filter(r => r.meta.variant === 'feedback');
  assert.equal(edits.length, 3);
  assert.equal(edits[0].meta.sourceId, rows[8].id);
  assert.ok(val.every(r => r.meta.sourceId !== rows[8].id));
});

test('未编辑的反馈也计入约 15% 的保真样本', () => {
  const { stats } = buildDataset(rows, rows.slice(0, 6).map(({ text }) => ({ cleanedText: text, finalText: text })));
  assert.equal(stats.feedbackRows, 18);
  assert.ok(Math.abs(stats.identityRows / (stats.train + stats.val) - 0.15) < 0.01);
});
