import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { afterEach, expect, it, vi } from 'vitest';
import express from 'express';
import compression from 'compression';
import { apiBoundary } from './api-boundary.js';
import { localVoiceProcesses, WarmWorker } from './voice-processes.js';
import { VoiceService, validateVoiceAudio, voiceRouter } from './voice-service.js';

const cleanups: (() => Promise<unknown> | void)[] = [];
afterEach(async () => { vi.useRealTimers(); for (const close of cleanups.splice(0).reverse()) await close(); });
const raw = '嗯，请检查 Codex 端口 8080。';
const cleaned = '请检查 Codex 端口 8080。';
const styled = '检查 Codex 的端口 8080。';
const base = 'models/qwen2.5-1.5b-instruct-q4_k_m.gguf';
const personal = 'models/qwen2.5-1.5b-personal-style-q4_k_m.gguf';

function wav(samples = 1600) {
  const data = Buffer.alloc(44 + samples * 2);
  data.write('RIFF'); data.writeUInt32LE(data.length - 8, 4); data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16); data.writeUInt16LE(1, 20); data.writeUInt16LE(1, 22);
  data.writeUInt32LE(16000, 24); data.writeUInt32LE(32000, 28); data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34); data.write('data', 36); data.writeUInt32LE(samples * 2, 40);
  return { audioBase64: data.toString('base64'), mimeType: 'audio/wav', durationMs: samples / 16 };
}
async function setup() {
  const dir = await mkdtemp(join(process.cwd(), 'node_modules', '.voice-test-'));
  const asr = { run: vi.fn(async () => raw), close: vi.fn() };
  const style = { run: vi.fn(async () => styled), close: vi.fn() };
  const processes = { asr: vi.fn(() => asr), style: vi.fn(() => style) };
  const service = new VoiceService(dir, processes);
  cleanups.push(async () => { service.close(); await rm(dir, { recursive: true, force: true }); });
  async function add(name: string, value = 'fixture') {
    const file = join(dir, name);
    await mkdir(dirname(file), { recursive: true }); await writeFile(file, value);
  }
  const install = () => Promise.all(['venv/Scripts/python.exe', 'bin/asr-worker.py', 'bin/llama-server.exe',
    'models/sensevoice-small-int8/model.int8.onnx', 'models/sensevoice-small-int8/tokens.txt'].map(name => add(name)));
  return { service, add, install, dir, asr, style, processes };
}

it('accepts multi-minute recordings and rejects invalid formats or extreme sizes', () => {
  expect(validateVoiceAudio(wav(960000))).toMatchObject({ durationMs: 60000 });
  // 90-second recording must pass without a 60s cap.
  expect(validateVoiceAudio(wav(16000 * 90))).toMatchObject({ durationMs: 90000 });
  for (const bad of [{}, { ...wav(), durationMs: 0 }, { ...wav(), audioBase64: '!!!!' }, { ...wav(), audioBase64: 'AAAA' },
    { ...wav(), mimeType: 'text/plain' }]) expect(() => validateVoiceAudio(bad)).toThrow();
});

it('detects installation and prefers a newly added personal model without restarting', async () => {
  const { service, install, add, processes, style } = await setup();
  expect(await service.status()).toMatchObject({ available: false, feedbackCount: 0 });
  await expect(service.transcribe(wav())).rejects.toThrow('asr-unavailable');
  await install();
  expect(await service.transcribe(wav())).toMatchObject({ styledText: cleaned, styleSource: 'rules-only' });
  await add(base); await add('style_examples.json', '["需要检查界面。"]'); await add('physical-cores.txt', '12');
  expect(await service.transcribe(wav())).toMatchObject({ styleSource: 'base-fewshot', styledText: styled });
  expect(processes.style).toHaveBeenCalledWith(expect.any(String), expect.stringContaining('instruct'),
    expect.any(Number), ['需要检查界面。']);
  await add(personal);
  expect((await service.status()).styleModelKind).toBe('personal-lora');
  expect((await service.transcribe(wav())).styleSource).toBe('personal-lora');
  expect(processes.asr).toHaveBeenCalledTimes(1);
  expect(style.close).toHaveBeenCalledTimes(1);
  expect(processes.style).toHaveBeenLastCalledWith(expect.any(String), expect.any(String), expect.any(Number), []);
});

it('returns only cleaned speech on hallucinations, timeouts or failures', async () => {
  const { service, install, add, style, asr } = await setup();
  await install(); await add(personal);
  style.run.mockResolvedValueOnce(styled.replace('8080', '8090')).mockRejectedValueOnce(new Error('worker'));
  expect(await service.transcribe(wav())).toMatchObject({ styledText: cleaned, fallbackReason: 'numbers', styleSource: 'rules-only' });
  expect(await service.transcribe(wav())).toMatchObject({ styledText: cleaned, fallbackReason: 'style-failed' });
  asr.run.mockResolvedValueOnce('嗯，呃。').mockRejectedValueOnce(new Error('worker'));
  await expect(service.transcribe(wav())).rejects.toThrow('no-speech');
  await expect(service.transcribe(wav())).rejects.toThrow('asr-failed');
});

it('serializes writes, strips unrelated fields, redacts and counts feedback after restart', async () => {
  const { service, dir } = await setup();
  const body = { provider: 'codex', rawText: raw, cleanedText: cleaned, styledText: styled,
    finalText: '在 /home/demo/doc 检查 192.0.2.9。', edited: true, unrelated: 'discard' };
  await Promise.all([service.feedback(body), service.feedback(body)]);
  await expect(service.feedback({ ...body, rawText: '请检查 secret 标记。' })).rejects.toThrow();
  await expect(service.feedback({ ...body, provider: 'unknown' })).rejects.toThrow();
  const saved = await readFile(join(dir, 'edit-feedback.jsonl'), 'utf8');
  expect(saved).toContain('<USER_HOME>/doc 检查 <IP>'); expect(saved).not.toContain('discard');
  expect((await service.status()).feedbackCount).toBe(2);
  expect((await new VoiceService(dir).status()).feedbackCount).toBe(2);
});

it('flushes first real HTTP line before rewriting and guards all routes', async () => {
  const { service, install, add, style } = await setup();
  await install(); await add(personal);
  const app = express();
  app.use(compression());
  app.use('/api', apiBoundary((req, res, next) => req.header('X-Test') ? next() : res.sendStatus(401)));
  app.use('/api/voice', voiceRouter(service, origin => { if (origin) throw new Error(); }));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  cleanups.push(() => { server.closeAllConnections(); server.close(); });
  const url = 'http://127.0.0.1:' + (server.address() as import('node:net').AddressInfo).port + '/api/voice/';
  const post = (body: unknown, headers = {}) => fetch(url + 'transcribe', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Test': 'yes', ...headers }, body: JSON.stringify(body) });
  for (const name of ['status', 'feedback', 'transcribe']) {
    expect((await fetch(url + name, { method: name === 'status' ? 'GET' : 'POST' })).status).toBe(401);
  }
  expect((await post(wav(), { Origin: 'https://example.invalid' })).status).toBe(403);
  expect((await post({ ...wav(), durationMs: 0 })).status).toBe(400);
  // Raw binary audio/wav streaming avoids Base64 inflation on long mobile recordings.
  const rawBuf = Buffer.from(wav(16000 * 2).audioBase64, 'base64');
  const rawRes = await fetch(url + 'transcribe?skipStyle=1', {
    method: 'POST',
    headers: { 'Content-Type': 'audio/wav', 'X-Test': 'yes' },
    body: rawBuf,
  });
  expect(rawRes.status).toBe(200);
  expect(await rawRes.json()).toMatchObject({ stage: 'styled', styledText: cleaned, fallbackReason: 'style-disabled' });
  expect(await (await post(wav())).json()).toMatchObject({ stage: 'styled', styledText: styled });
  for (const flag of [true, false]) {
    let finish!: (value: string) => void;
    const wait = new Promise<string>(resolve => { finish = resolve; });
    style.run.mockReturnValueOnce(wait);
    const response = await post({ ...wav(), stream: flag }, flag ? {} : { Accept: 'application/x-ndjson' });
    const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
    expect(JSON.parse((await reader.read()).value!)).toMatchObject({ stage: 'asr', cleanedText: cleaned });
    finish(styled);
    expect(JSON.parse((await reader.read()).value!)).toMatchObject({ stage: 'styled', styledText: styled });
    expect((await reader.read()).done).toBe(true);
  }
});

it('reaps idle workers and closes a stuck process before reuse', async () => {
  vi.useFakeTimers();
  const worker = new WarmWorker(1800000);
  const close = vi.fn();
  const create = () => ({ run: async (input: string) => input, close });
  await worker.run('a', create, 'speech', 20);
  await vi.advanceTimersByTimeAsync(1799999); expect(close).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1); expect(close).toHaveBeenCalledOnce();
  const stalled = worker.run('b', () => ({ run: () => new Promise(() => {}), close }), '', 20);
  const test = expect(stalled).rejects.toThrow('timeout');
  await vi.advanceTimersByTimeAsync(20); await test;
  expect(close).toHaveBeenCalledTimes(2);
  worker.dispose();
});

it('exercises Python line protocol and loopback llama-server settings through injected IO', async () => {
  const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(),
    stderr: new PassThrough(), kill: vi.fn() });
  const launch = vi.fn(() => child as unknown as ChildProcessWithoutNullStreams);
  const request = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    if (String(url).endsWith('/health')) return new Response('ok');
    const data = JSON.parse(init!.body as string);
    expect(data).toMatchObject({ temperature: 0.1, cache_prompt: true });
    expect(data.max_tokens).toBeLessThanOrEqual(1024);
    expect(data.messages[0].content).toContain('示例文本');
    return Response.json({ choices: [{ message: { content: styled } }] });
  });
  const factory = localVoiceProcesses({ launch, port: async () => 54321, fetch: request });
  const asr = factory.asr('runtime');
  const promise = asr.run('AAAA');
  expect(JSON.parse(child.stdin.read().toString())).toEqual({ audioBase64: 'AAAA' });
  child.stdout.write(JSON.stringify({ text: raw }) + '\n');
  expect(await promise).toBe(raw); asr.close();
  const server = factory.style('runtime', base, 6, ['示例文本']);
  expect(await server.run(cleaned)).toBe(styled);
  expect(launch).toHaveBeenLastCalledWith(expect.any(String), expect.arrayContaining(['127.0.0.1', '54321', '-t', '6']));
  server.close();
});

it('archives confirmed WAV clips into recordings/ and audio-manifest.jsonl and honors skipStyle', async () => {
  const { dir, asr, style, service, install } = await setup();
  await install();
  asr.run.mockResolvedValueOnce('呃，开启本地流档和维调，测试 NT gravity。');
  const res = await service.transcribe({ ...wav(), skipStyle: true });
  expect(style.run).not.toHaveBeenCalled();
  expect(res.fallbackReason).toBe('style-disabled');
  expect(res.cleanedText).toBe('开启本地留档和微调，测试 Antigravity。');
  expect(res.clipId).toMatch(/^[0-9a-f-]{36}$/);

  const fb = await service.feedback({
    clipId: res.clipId, rawText: res.rawText, cleanedText: res.cleanedText,
    styledText: res.styledText, finalText: '开启本地留档和微调，测试 Antigravity。',
    edited: false, provider: 'antigravity',
  });
  expect(fb).toEqual({ ok: true, archived: true });
  expect(await service.status()).toMatchObject({ feedbackCount: 1, recordedClipsCount: 1, recommendedTrainThreshold: 100 });
  const manifest = JSON.parse((await readFile(join(dir, 'audio-manifest.jsonl'), 'utf8')).trim());
  expect(manifest.audioFile).toBe(`recordings/${res.clipId}.wav`);
  const savedWav = await readFile(join(dir, manifest.audioFile));
  expect(savedWav.toString('ascii', 0, 4)).toBe('RIFF');
});
