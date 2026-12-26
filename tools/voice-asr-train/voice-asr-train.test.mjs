import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isAlignedForAsr, prepareAsrDataset } from './prepare_asr_dataset.mjs';

function makeWav(seconds = 1) {
  const n = 16000 * seconds;
  const buf = Buffer.alloc(44 + n * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * 2, 4); buf.write('WAVEfmt ', 8);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24); buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32); buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(n * 2, 40);
  return buf;
}

test('isAlignedForAsr accepts typo/English corrections and rejects hand-appended extra sentences', () => {
  assert.equal(isAlignedForAsr('我认可你的这个流档和维调方案，不需要调用 Codex。', '我认可你的这个留档和微调方案，不需要调用 Codex。').ok, true);
  assert.equal(isAlignedForAsr('将任务156写到多一针协作大大R模型调研文档里', '将任务156写到多agent协作大模型调研文档里').ok, true);
  // User appended an entire second sentence by hand after ASR -> must be excluded from ASR alignment
  assert.equal(
    isAlignedForAsr('我认可这个方案。', '我认可这个方案。还有这个风格转写感觉用处不大，英文识别正确率也不高，请帮我顺便改一下。').ok,
    false,
  );
});

test('prepareAsrDataset filters misaligned/sensitive clips and packages valid FunASR train/val bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'voice-asr-train-'));
  try {
    const voiceDir = join(root, 'voice');
    const outDir = join(root, 'bundle');
    await mkdir(join(voiceDir, 'recordings'), { recursive: true });
    for (const id of ['clip1', 'clip2', 'clip3', 'clip_drift', 'clip_secret']) {
      await writeFile(join(voiceDir, 'recordings', `${id}.wav`), makeWav(2));
    }
    const rows = [
      { id: 'clip1', audioFile: 'recordings/clip1.wav', cleanedText: '帮我看一下风群对话', finalText: '帮我看一下蜂群对话' },
      { id: 'clip2', audioFile: 'recordings/clip2.wav', cleanedText: '测试 NT gravity 连接', finalText: '测试 Antigravity 连接' },
      { id: 'clip3', audioFile: 'recordings/clip3.wav', cleanedText: '开启本地流档和维调', finalText: '开启本地留档和微调' },
      { id: 'clip_drift', audioFile: 'recordings/clip_drift.wav', cleanedText: '好的', finalText: '好的，另外帮我把整个架构全部推倒重来再补十个功能。' },
      { id: 'clip_secret', audioFile: 'recordings/clip_secret.wav', cleanedText: '我的密码是 secret', finalText: '我的密码是 secret123' },
    ];
    await writeFile(join(voiceDir, 'audio-manifest.jsonl'), rows.map(r => JSON.stringify(r) + '\n').join(''), 'utf8');

    const stats = await prepareAsrDataset({ voiceDir, outDir, seed: 42 });
    assert.equal(stats.total, 5);
    assert.equal(stats.kept, 3);
    assert.equal(stats.train, 2);
    assert.equal(stats.val, 1);
    const trainLines = (await readFile(join(outDir, 'train.jsonl'), 'utf8')).trim().split('\n');
    const valLines = (await readFile(join(outDir, 'val.jsonl'), 'utf8')).trim().split('\n');
    assert.equal(trainLines.length, 2);
    assert.equal(valLines.length, 1);
    const first = JSON.parse(trainLines[0]);
    assert.match(first.source, /^wavs\/clip\d+\.wav$/);
    assert.equal(first.text_language, '<|zh|>');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
