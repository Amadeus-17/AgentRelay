import assert from 'node:assert/strict';
import { test } from 'node:test';
import { editVoiceDraft, encodeWav, parseVoiceStream, receiveStyle, recognized, switchVoiceVersion, voiceFeedback,
  type AsrStage, type StyledStage } from '../src/voice';

const asr: AsrStage = { stage: 'asr', rawText: '嗯，检查下 UI。', cleanedText: '检查下 UI。', asrMs: 45 };
const style: StyledStage = { ...asr, stage: 'styled', styledText: '检查 UI。', styleSource: 'personal-lora', rewriteMs: 20, totalMs: 65 };

test('ASR immediately updates the composer even with split UTF-8, CRLF and delayed second stage', async () => {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const response = new Response(new ReadableStream({ start(c) { writer = c; } }));
  const encoder = new TextEncoder();
  const stages: string[] = [];
  let seen!: () => void;
  const first = new Promise<void>(resolve => { seen = resolve; });
  const pending = parseVoiceStream(response, event => {
    stages.push(event.stage);
    if (event.stage === 'asr') { assert.equal(event.cleanedText, asr.cleanedText); seen(); }
  });
  const bytes = encoder.encode(JSON.stringify(asr) + '\r\n');
  for (const byte of bytes) writer.enqueue(new Uint8Array([byte]));
  await first;
  assert.deepEqual(stages, ['asr']);
  writer.enqueue(encoder.encode('\n' + JSON.stringify(style)));
  writer.close();
  assert.deepEqual(await pending, style);
  assert.deepEqual(stages, ['asr', 'styled']);
});

test('coalesced lines work, interrupted or out-of-order streams do not overwrite drafts', async () => {
  const stage = (s: object) => JSON.stringify(s) + '\n';
  const seen: string[] = [];
  await parseVoiceStream(new Response(stage(asr) + stage(style)), item => seen.push(item.stage));
  assert.deepEqual(seen, ['asr', 'styled']);
  await assert.rejects(parseVoiceStream(new Response(stage(style)), () => assert.fail()));
  await assert.rejects(parseVoiceStream(new Response(stage(asr)), item => seen.push(item.stage)));
  assert.deepEqual(seen, ['asr', 'styled', 'asr']);
});

test('users can type immediately, including undoing edits, and must opt in to a late style', () => {
  const first = recognized('已有草稿', asr);
  assert.equal(first.text, '已有草稿\n检查下 UI。');
  const changed = editVoiceDraft(first, '我已经改完了。');
  const arrived = receiveStyle(changed, style);
  assert.equal(arrived.text, changed.text);
  assert.equal(arrived.offerStyle, true);
  assert.equal(switchVoiceVersion(arrived, 'styled').text, '已有草稿\n检查 UI。');
  const undo = editVoiceDraft(changed, first.text);
  assert.equal(receiveStyle(undo, style).text, first.text);
  assert.equal(receiveStyle(editVoiceDraft(first, ''), style).text, '');
});

test('untouched draft upgrades, explicit raw choice persists, switching versions uses originals', () => {
  const first = recognized('', asr);
  const complete = receiveStyle(first, style);
  assert.equal(complete.text, style.styledText);
  assert.equal(switchVoiceVersion(complete, 'raw').text, asr.rawText);
  assert.equal(switchVoiceVersion(complete, 'cleaned').text, asr.cleanedText);
  assert.equal(receiveStyle(switchVoiceVersion(first, 'raw'), style).text, asr.rawText);
  assert.equal(receiveStyle(first, { ...style, styleSource: 'rules-only', styledText: asr.cleanedText }).version, 'cleaned');
});

test('feedback uses final sent text and supports sending before style completion', () => {
  const first = recognized('', asr), ready = receiveStyle(first, style);
  assert.deepEqual(voiceFeedback(ready, '手动修改 UI。', 'codex'), { rawText: asr.rawText, cleanedText: asr.cleanedText,
    styledText: style.styledText, finalText: '手动修改 UI。', provider: 'codex', edited: true });
  assert.equal(voiceFeedback(first, first.text, 'antigravity').styledText, asr.cleanedText);
  assert.equal(voiceFeedback(ready, ready.text, 'codex').edited, false);
});

test('browser WAV is PCM16 mono and supports recordings longer than one minute', () => {
  const audio = encodeWav(new Float32Array([1, -1, ...new Array(158).fill(0)]));
  const bytes = Buffer.from(audio.audioBase64!, 'base64');
  assert.equal(bytes.toString('ascii', 8, 16), 'WAVEfmt ');
  assert.equal(bytes.readUInt32LE(24), 16000);
  assert.equal(bytes.readInt16LE(44), 32767);
  assert.equal(bytes.readInt16LE(46), -32768);
  assert.equal(bytes.length, 364);
  assert.equal(audio.durationMs, 10);
  assert.equal(encodeWav(new Float32Array(16000 * 90)).durationMs, 90000);
});
