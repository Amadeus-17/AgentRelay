import express, { type ErrorRequestHandler } from 'express';
import { randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, mkdir, readdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { cleanVoiceFillers, sanitizeVoiceText, stripRewritePrefix, verifyRewriteFidelity, type VoiceHotwordRule } from './voice-rules.js';
import { localVoiceProcesses, WarmWorker, type VoiceProcesses } from './voice-processes.js';

const personal = 'qwen2.5-1.5b-personal-style-q4_k_m.gguf';
const base = 'qwen2.5-1.5b-instruct-q4_k_m.gguf';
// Support long continuous recordings (up to ~2.2 hours of 16 kHz mono PCM16 WAV).
const maxBytes = 256 * 1024 * 1024;
const maxJsonBytes = 96 * 1024 * 1024;
const maxTempInlineBytes = 2 * 1024 * 1024;
const maxArchiveClipBytes = 20 * 1024 * 1024;
const maxRawTextChars = 100_000;
const maxStyleChars = 2000;
const maxPendingClips = 16;
const clipTtlMs = 15 * 60_000;
const maxArchiveBytes = 500 * 1024 * 1024;
const recommendedTrainThreshold = 100;
const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type StyleKind = 'personal-lora' | 'base-fewshot' | 'rules-only';
type AsrStage = { stage: 'asr'; clipId: string; rawText: string; cleanedText: string; asrMs: number };
class VoiceError extends Error {
  constructor(readonly status: number, code: string) { super(code); }
}

export function validateVoiceWav(wav: Buffer) {
  if (!Buffer.isBuffer(wav) || wav.length <= 44) throw new VoiceError(400, 'invalid-wav');
  if (wav.length > maxBytes) throw new VoiceError(413, 'audio-limit');
  if (wav.length % 2 || wav.toString('ascii', 0, 4) !== 'RIFF' ||
    wav.toString('ascii', 8, 16) !== 'WAVEfmt ' || wav.readUInt32LE(4) !== wav.length - 8 ||
    wav.readUInt32LE(16) !== 16 || wav.readUInt16LE(20) !== 1 || wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== 16000 || wav.readUInt32LE(28) !== 32000 || wav.readUInt16LE(32) !== 2 ||
    wav.readUInt16LE(34) !== 16 || wav.toString('ascii', 36, 40) !== 'data' || wav.readUInt32LE(40) !== wav.length - 44) {
    throw new VoiceError(400, 'invalid-wav');
  }
  return { wav, durationMs: Math.round((wav.length - 44) / 32) };
}

export function validateVoiceAudio(body: Record<string, unknown> | undefined) {
  const { mimeType, audioBase64, durationMs } = body ?? {};
  if (typeof durationMs !== 'number' || !Number.isFinite(durationMs) || durationMs <= 0 ||
      typeof audioBase64 !== 'string' || (mimeType !== 'audio/wav' && mimeType !== 'audio/x-wav')) {
    throw new VoiceError(400, 'invalid-audio');
  }
  if (audioBase64.length > Math.ceil(maxBytes * 4 / 3)) throw new VoiceError(413, 'audio-limit');
  if (audioBase64.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(audioBase64)) throw new VoiceError(400, 'invalid-base64');
  const wav = Buffer.from(audioBase64, 'base64');
  const validated = validateVoiceWav(wav);
  return { audioBase64, wav: validated.wav, durationMs: validated.durationMs };
}

async function present(file: string) {
  const info = await stat(file).catch(() => null);
  return !!info?.isFile() && info.size > 0;
}

export function voiceDirectory() {
  return process.env.DESKDUO_VOICE_DIR || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DeskDuo', 'voice');
}

export class VoiceService {
  private asr: WarmWorker;
  private style: WarmWorker;
  private readonly feedbackFile: string;
  private readonly manifestFile: string;
  private readonly recordingsDir: string;
  private readonly pendingClips = new Map<string, { wav: Buffer; durationMs: number; expiresAt: number }>();
  private count?: Promise<number>;
  private recordedCount?: Promise<number>;
  private writes = Promise.resolve();
  constructor(private dir = voiceDirectory(), private processes: VoiceProcesses = localVoiceProcesses(),
    idleMs = 30 * 60_000, private timeoutMs = 90_000) {
    this.asr = new WarmWorker(idleMs);
    this.style = new WarmWorker(idleMs);
    this.feedbackFile = join(dir, 'edit-feedback.jsonl');
    this.manifestFile = join(dir, 'audio-manifest.jsonl');
    this.recordingsDir = join(dir, 'recordings');
  }

  private pruneClips(now = Date.now()) {
    for (const [id, clip] of this.pendingClips) {
      if (clip.expiresAt <= now) this.pendingClips.delete(id);
    }
    while (this.pendingClips.size > maxPendingClips) {
      const oldest = this.pendingClips.keys().next().value;
      if (oldest) this.pendingClips.delete(oldest);
      else break;
    }
  }

  private async countLines(file: string) {
    if (!(await present(file))) return 0;
    let count = 0;
    for await (const line of createInterface({ input: createReadStream(file), crlfDelay: Infinity })) {
      if (line.trim()) count++;
    }
    return count;
  }

  private async asrEngine(): Promise<'sensevoice' | 'whisper'> {
    const env = (process.env.DESKDUO_ASR_ENGINE || '').toLowerCase();
    if (env === 'whisper') return 'whisper';
    try {
      const cfg = JSON.parse(await readFile(join(this.dir, 'config.json'), 'utf8')) as { asrEngine?: string };
      if (cfg?.asrEngine?.toLowerCase() === 'whisper') return 'whisper';
    } catch { /* Config optional */ }
    return 'sensevoice';
  }

  private async readiness() {
    const models = join(this.dir, 'models');
    const sense = join(models, 'sensevoice-small-int8');
    const [asrReady, server, hasPersonal, hasBase, asrEngine] = await Promise.all([
      Promise.all([join(this.dir, 'venv', 'Scripts', 'python.exe'), join(this.dir, 'bin', 'asr-worker.py'),
        join(sense, 'tokens.txt'), join(sense, 'model.int8.onnx')].map(present)).then(result => result.every(Boolean)),
      present(join(this.dir, 'bin', 'llama-server.exe')), present(join(models, personal)), present(join(models, base)),
      this.asrEngine(),
    ]);
    const styleModelKind: StyleKind = server && hasPersonal ? 'personal-lora' : server && hasBase ? 'base-fewshot' : 'rules-only';
    return { available: asrReady, asrReady, styleReady: styleModelKind !== 'rules-only', styleModelKind, asrEngine };
  }

  async status() {
    const [ready, feedbackCount, recordedClipsCount] = await Promise.all([
      this.readiness(),
      (this.count ??= this.countLines(this.feedbackFile)),
      (this.recordedCount ??= this.countLines(this.manifestFile)),
    ]);
    return { ...ready, feedbackCount, recordedClipsCount, recommendedTrainThreshold };
  }

  private async examples() {
    for (const file of [join(this.dir, 'style_examples.json'), join(this.dir, 'models', 'style_examples.json')]) {
      try {
        const items: unknown = JSON.parse(await readFile(file, 'utf8'));
        if (Array.isArray(items)) return items.map(item => sanitizeVoiceText(item?.text ?? item))
          .filter((s): s is string => !!s && s.length <= 400).slice(0, 4);
      } catch { /* Examples are optional. */ }
    }
    return [];
  }

  private async hotwords(): Promise<VoiceHotwordRule[]> {
    const file = join(this.dir, 'hotwords.json');
    try {
      const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
      if (Array.isArray(parsed)) {
        return parsed.flatMap(item => item && typeof item === 'object' && typeof (item as VoiceHotwordRule).from === 'string' &&
          typeof (item as VoiceHotwordRule).to === 'string' ? [{ from: (item as VoiceHotwordRule).from, to: (item as VoiceHotwordRule).to }] : []);
      }
      if (parsed && typeof parsed === 'object') {
        return Object.entries(parsed as Record<string, unknown>)
          .flatMap(([from, to]) => typeof to === 'string' ? [{ from, to }] : []);
      }
    } catch { /* Custom hotwords are optional. */ }
    return [];
  }

  async transcribe(body: Record<string, unknown> & { wav?: Buffer }, onAsr?: (value: AsrStage) => void) {
    const start = Date.now();
    const validated = Buffer.isBuffer(body?.wav)
      ? { ...validateVoiceWav(body.wav), audioBase64: undefined as string | undefined }
      : validateVoiceAudio(body);
    const { wav, durationMs } = validated;
    const skipStyle = body.skipStyle === true;
    const { asrReady, styleModelKind } = await this.readiness();
    if (!asrReady) throw new VoiceError(503, 'asr-unavailable');
    const asrTimeout = Math.min(20 * 60_000, Math.max(this.timeoutMs, Math.ceil(durationMs * 0.5) + 60_000));
    let rawText: string;
    let tempWavPath: string | undefined;
    try {
      let workerInput: string;
      if (wav.length > maxTempInlineBytes || !validated.audioBase64) {
        tempWavPath = join(tmpdir(), `agentrelay-asr-${randomUUID()}.wav`);
        await writeFile(tempWavPath, wav, { mode: 0o600 });
        workerInput = 'file:' + tempWavPath;
      } else {
        workerInput = validated.audioBase64;
      }
      rawText = (await this.asr.run('sensevoice', () => this.processes.asr(this.dir), workerInput, asrTimeout)).trim();
    } catch { throw new VoiceError(503, 'asr-failed'); }
    finally {
      if (tempWavPath) await unlink(tempWavPath).catch(() => {});
    }
    if (rawText.length > maxRawTextChars) throw new VoiceError(422, 'asr-too-long');
    const cleanedText = cleanVoiceFillers(rawText, await this.hotwords());
    if (!cleanedText) throw new VoiceError(422, 'no-speech');
    const clipId = randomUUID();
    if (wav.length <= maxArchiveClipBytes) {
      this.pruneClips();
      this.pendingClips.set(clipId, { wav, durationMs, expiresAt: Date.now() + clipTtlMs });
    }
    const stage: AsrStage = { stage: 'asr', clipId, rawText, cleanedText, asrMs: Date.now() - start };
    onAsr?.(stage);
    const styleStart = Date.now();
    let styledText = cleanedText, styleSource: StyleKind = 'rules-only';
    let fallbackReason: string | undefined;
    if (skipStyle) fallbackReason = 'style-disabled';
    else if (cleanedText.length > maxStyleChars) fallbackReason = 'too-long-for-style';
    else if (styleModelKind === 'rules-only') fallbackReason = 'style-unavailable';
    else {
      try {
        const model = join(this.dir, 'models', styleModelKind === 'personal-lora' ? personal : base);
        const examples = styleModelKind === 'base-fewshot' ? await this.examples() : [];
        const cores = Number(await readFile(join(this.dir, 'physical-cores.txt'), 'utf8').catch(() => ''));
        const threads = Math.max(1, Math.min(10, availableParallelism(), Number.isInteger(cores) && cores > 0 ? cores : 10));
        const result = stripRewritePrefix(await this.style.run(model, () =>
          this.processes.style(this.dir, model, threads, examples), cleanedText, this.timeoutMs));
        const check = verifyRewriteFidelity(cleanedText, result);
        if (check.ok) { styledText = result; styleSource = styleModelKind; }
        else fallbackReason = check.reason;
      } catch { fallbackReason = 'style-failed'; }
    }
    return { ...stage, stage: 'styled' as const, styledText, styleSource, fallbackReason,
      rewriteMs: Date.now() - styleStart, totalMs: Date.now() - start };
  }

  private async enforceArchiveLimit() {
    const names = await readdir(this.recordingsDir).catch(() => []);
    const entries: Array<{ full: string; size: number; mtimeMs: number }> = [];
    let total = 0;
    for (const name of names) {
      if (!name.endsWith('.wav')) continue;
      const full = join(this.recordingsDir, name);
      const info = await stat(full).catch(() => null);
      if (!info?.isFile()) continue;
      total += info.size;
      entries.push({ full, size: info.size, mtimeMs: info.mtimeMs });
    }
    if (total <= maxArchiveBytes) return;
    entries.sort((a, b) => a.mtimeMs - b.mtimeMs);
    for (const item of entries) {
      if (total <= maxArchiveBytes) break;
      await unlink(item.full).catch(() => {});
      total -= item.size;
    }
  }

  async feedback(body: Record<string, unknown>) {
    const { provider, edited, clipId, archiveAudio } = body ?? {};
    if (typeof edited !== 'boolean' || typeof provider !== 'string' ||
        !['codex', 'antigravity', 'claude', 'chatgpt'].includes(provider)) throw new VoiceError(400, 'invalid-feedback');
    const fields = ['rawText', 'cleanedText', 'styledText', 'finalText'].map(key => sanitizeVoiceText(body[key]));
    if (fields.some(item => !item)) {
      if (typeof clipId === 'string') this.pendingClips.delete(clipId);
      throw new VoiceError(400, 'invalid-feedback');
    }
    const [rawText, cleanedText, styledText, finalText] = fields as [string, string, string, string];
    const line = JSON.stringify({ rawText, cleanedText, styledText, finalText, edited, provider }) + '\n';
    this.pruneClips();
    const id = typeof clipId === 'string' && uuidRe.test(clipId) ? clipId : undefined;
    const pending = id ? this.pendingClips.get(id) : undefined;
    if (id) this.pendingClips.delete(id);
    const shouldArchive = archiveAudio !== false && Boolean(pending && id);
    let archived = false;
    const write = this.writes.then(async () => {
      const count = await (this.count ??= this.countLines(this.feedbackFile));
      await mkdir(this.dir, { recursive: true });
      await appendFile(this.feedbackFile, line, { mode: 0o600 });
      this.count = Promise.resolve(count + 1);
      if (shouldArchive && pending && id) {
        const recorded = await (this.recordedCount ??= this.countLines(this.manifestFile));
        await mkdir(this.recordingsDir, { recursive: true });
        const rel = 'recordings/' + id + '.wav';
        const full = join(this.recordingsDir, id + '.wav');
        const partial = full + '.partial';
        await writeFile(partial, pending.wav, { mode: 0o600 });
        await rename(partial, full);
        const manifestRow = JSON.stringify({
          id, audioFile: rel, durationMs: pending.durationMs,
          rawText, cleanedText, styledText, finalText, edited, provider, at: new Date().toISOString(),
        }) + '\n';
        await appendFile(this.manifestFile, manifestRow, { mode: 0o600 });
        this.recordedCount = Promise.resolve(recorded + 1);
        archived = true;
        await this.enforceArchiveLimit();
      }
    });
    this.writes = write.catch(() => {});
    await write;
    return { ok: true, archived };
  }

  close() { this.pendingClips.clear(); this.asr.dispose(); this.style.dispose(); }
}

export function voiceRouter(service: VoiceService, checkOrigin: (origin: string | undefined) => void) {
  const router = express.Router();
  router.use((req, res, next) => {
    res.set('Cache-Control', 'no-store, no-transform');
    if (req.method === 'POST') {
      try { checkOrigin(req.get('origin')); } catch { res.status(403).json({ error: 'origin' }); return; }
    }
    next();
  });
  router.get('/status', async (_req, res) => { res.json(await service.status()); });
  const rawWav = express.raw({ type: ['audio/wav', 'audio/x-wav'], limit: maxBytes, inflate: false });
  const jsonBody = express.json({ limit: maxJsonBytes, inflate: false });
  router.post('/transcribe', (req, res, next) => {
    if (req.is('audio/wav') || req.is('audio/x-wav')) rawWav(req, res, next);
    else jsonBody(req, res, next);
  }, async (req, res) => {
    const isRaw = Buffer.isBuffer(req.body);
    const stream = isRaw
      ? (req.query.stream === '1' || req.get('accept')?.includes('application/x-ndjson'))
      : (req.body?.stream === true || req.get('accept')?.includes('application/x-ndjson'));
    const input = isRaw
      ? { wav: req.body as Buffer, skipStyle: req.query.skipStyle === '1' }
      : req.body;
    const result = await service.transcribe(input, stream ? stage => {
      res.set({ 'Content-Type': 'application/x-ndjson; charset=utf-8', 'X-Accel-Buffering': 'no' });
      res.write(JSON.stringify(stage) + '\n');
    } : undefined);
    if (stream) res.end(JSON.stringify(result) + '\n');
    else res.json(result);
  });
  router.post('/feedback', express.json({ limit: '512kb' }), async (req, res) => { res.json(await service.feedback(req.body)); });
  const errors: ErrorRequestHandler = (error, _req, res, _next) => {
    if (res.headersSent) { res.end(); return; }
    const status = error instanceof VoiceError ? error.status : [400, 413, 415].includes(error?.status) ? error.status : 500;
    res.status(status).json({ error: error instanceof VoiceError ? error.message : 'voice-request-failed' });
  };
  router.use(errors);
  return router;
}
