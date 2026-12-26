import { copyFile, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const here = dirname(fileURLToPath(import.meta.url));
export const defaultBundleDir = join(here, 'bundle');
const sensitiveRe = /sk-|ghp_|github_pat_|bearer\s|passw(?:or)?d|cookie|(?:token|authorization|proxy)["']?\s*[:=]|secret|-----BEGIN|api[_ -]?key|密码|口令|令牌|私钥|(?<!\d)(?!127\.0\.0\.1)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/i;

function randomFor(seed) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
}

function shuffled(rows, rand) {
  const out = [...rows];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function normalizeForDiff(text) {
  return String(text || '').toLowerCase().replace(/[\s，。！？；：、,.!?;:"'“”‘’()（）[\]【】-]+/g, '');
}

function lcsRatio(a, b) {
  const x = Array.from(a), y = Array.from(b);
  if (!x.length || !y.length) return 0;
  const dp = new Uint16Array(y.length + 1);
  for (let i = 1; i <= x.length; i++) {
    let prev = 0;
    for (let j = 1; j <= y.length; j++) {
      const temp = dp[j];
      dp[j] = x[i - 1] === y[j - 1] ? prev + 1 : Math.max(dp[j], dp[j - 1]);
      prev = temp;
    }
  }
  return (2 * dp[y.length]) / (x.length + y.length);
}

/**
 * Guard against audio-text misalignment: if the user hand-typed an extra sentence after
 * transcribing or completely rewrote the text, exclude that clip from ASR fine-tuning
 * (it still belongs in style-transfer edit-feedback, just not acoustic alignment!).
 */
export function isAlignedForAsr(cleanedText, finalText) {
  const a = normalizeForDiff(cleanedText);
  const b = normalizeForDiff(finalText);
  if (a.length < 3 || b.length < 3) return { ok: false, reason: 'too-short' };
  const ratio = b.length / a.length;
  if (ratio < 0.55 || ratio > 1.35) return { ok: false, reason: 'length-drift' };
  const sim = lcsRatio(a, b);
  if (sim < 0.50) return { ok: false, reason: 'alignment-drift' };
  return { ok: true, similarity: +sim.toFixed(4), lengthRatio: +ratio.toFixed(4) };
}

export function isValidWavBuffer(buf) {
  return buf.length > 44 && buf.length % 2 === 0 &&
    buf.toString('ascii', 0, 4) === 'RIFF' &&
    buf.toString('ascii', 8, 16) === 'WAVEfmt ' &&
    buf.readUInt16LE(20) === 1 && buf.readUInt16LE(22) === 1 &&
    buf.readUInt32LE(24) === 16000 && buf.readUInt16LE(34) === 16;
}

export async function prepareAsrDataset({
  voiceDir = process.env.DESKDUO_VOICE_DIR || join(process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'DeskDuo', 'voice'),
  outDir = defaultBundleDir,
  seed = 42,
} = {}) {
  const manifestPath = join(voiceDir, 'audio-manifest.jsonl');
  const raw = await readFile(manifestPath, 'utf8').catch(() => '');
  const lines = raw.split(/\r?\n/).filter(l => l.trim());
  const stats = { total: lines.length, kept: 0, filtered: {}, train: 0, val: 0 };
  const reject = reason => { stats.filtered[reason] = (stats.filtered[reason] ?? 0) + 1; };
  const usable = [];

  for (const line of lines) {
    let row;
    try { row = JSON.parse(line); } catch { reject('malformed'); continue; }
    const target = String(row.finalText || '').trim();
    const cleaned = String(row.cleanedText || row.rawText || '').trim();
    const audioRel = String(row.audioFile || '').trim();
    if (!target || !audioRel || sensitiveRe.test(target)) { reject('sensitive-or-empty'); continue; }
    const align = isAlignedForAsr(cleaned, target);
    if (!align.ok) { reject(align.reason); continue; }
    const audioSrc = resolve(voiceDir, audioRel);
    if (!audioSrc.startsWith(resolve(voiceDir))) { reject('invalid-path'); continue; }
    const info = await stat(audioSrc).catch(() => null);
    if (!info?.isFile() || info.size <= 44) { reject('missing-audio'); continue; }
    const buf = await readFile(audioSrc);
    if (!isValidWavBuffer(buf)) { reject('invalid-wav'); continue; }
    const frames = Math.round((buf.length - 44) / 320); // 10ms frames for FunASR source_len
    if (frames < 30 || frames > 6000) { reject('duration-bounds'); continue; }
    usable.push({ id: String(row.id || `clip_${usable.length + 1}`), audioSrc, target, frames });
  }

  const rand = randomFor(seed);
  const ordered = shuffled(usable, rand);
  const valCount = ordered.length >= 10 ? Math.max(1, Math.round(ordered.length * 0.1)) : ordered.length > 1 ? 1 : 0;
  const valRows = ordered.slice(0, valCount);
  const trainRows = ordered.slice(valCount);

  const wavOut = join(outDir, 'wavs');
  await mkdir(wavOut, { recursive: true });
  const toFunAsr = async rows => {
    const out = [];
    for (const item of rows) {
      const name = item.id.replace(/[^a-zA-Z0-9_-]/g, '') + '.wav';
      await copyFile(item.audioSrc, join(wavOut, name));
      out.push({
        key: item.id,
        source: `wavs/${name}`,
        source_len: item.frames,
        target: item.target,
        target_len: Array.from(item.target).length,
        text_language: '<|zh|>',
        emo_target: '<|NEUTRAL|>',
        event_target: '<|Speech|>',
        with_or_wo_itn: '<|withitn|>',
      });
    }
    return out;
  };

  const trainData = await toFunAsr(trainRows);
  const valData = await toFunAsr(valRows);
  stats.kept = usable.length;
  stats.train = trainData.length;
  stats.val = valData.length;

  await writeFile(join(outDir, 'train.jsonl'), trainData.map(r => JSON.stringify(r) + '\n').join(''), 'utf8');
  await writeFile(join(outDir, 'val.jsonl'), valData.map(r => JSON.stringify(r) + '\n').join(''), 'utf8');
  await writeFile(join(outDir, 'dataset_stats.json'), JSON.stringify(stats, null, 2) + '\n', 'utf8');
  return stats;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { 'voice-dir': { type: 'string' }, out: { type: 'string' }, seed: { type: 'string', default: '42' } } });
  prepareAsrDataset({ voiceDir: values['voice-dir'], outDir: values.out, seed: Number(values.seed) })
    .then(stats => console.log(JSON.stringify(stats)))
    .catch(err => { console.error(err?.message || '准备 ASR 数据集失败'); process.exitCode = 1; });
}
