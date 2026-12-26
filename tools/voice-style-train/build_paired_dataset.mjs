import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { dataDir, idFor, keyOf, readLines, safePath, sanitizePrompt, save } from './extract_corpus.mjs';

export const SYSTEM = '将用户的语音转写文本改写为用户的手打叙述风格：保持原意与全部数字、路径、英文术语完全不变，精简口语冗余并整理为清晰干练的表达，不扩写、不回答问题。';
export function randomFor(seed) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296);
}
function shuffled(rows, random) {
  const result = [...rows];
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }
  return result;
}

const protectedPart = /(?:https?:\/\/|[a-z]:[\\/]|<USER_HOME>[\\/]|[~.]{0,2}\/|[\w.-]+[\\/])[^\s，。？！；、：“”]+|<IP>|<USER_HOME>|[a-z\d_]+(?:[.+#-][a-z\d_]+)*(?:\+\+|#)?/gi;
export function entities(text) {
  return (text.match(protectedPart) ?? []).map(t => /[\\/]/.test(t) ? t : t.toLowerCase()).sort();
}
export const sameEntities = (left, right) => JSON.stringify(entities(left)) === JSON.stringify(entities(right));

function loosen(text, level, random) {
  const pieces = [];
  const masked = text.replace(/(^|[\s，。；])([（(]?)(\d{1,2}|[一二三四五六七八九十]+)(?:[）)、]|\.(?!\d))\s*/gu,
    (_, before, _open, n) => before + '第' + n + '点 ')
    .replace(protectedPart, t => {
      pieces.push(/^(?:Codex|APK|UI|API|HTTP|GPU|CPU|JSON|Android|Windows|Qwen|LoRA|GGUF|Bug|SDK|GitHub)$/i.test(t)
        && (level > 1 || random() > 0.5) ? t.toLowerCase() : t);
      return '«' + (pieces.length - 1) + '»';
    });
  const words = new Map([['是否', '是不是'], ['如果', '要是'], ['同时', '还有就是'], ['因此', '所以'],
    ['此外', '还有'], ['需要', '得'], ['如何', '怎么'], ['检查', '看一下'], ['修复', '修一下'],
    ['可以', '能够'], ['并且', '而且'], ['目前', '现在'], ['以及', '还有'], ['请', '麻烦你']]);
  let result = masked
    .replace(/(这个|就是|那个)(?:[，, \t]*\1)+/g, '$1')
    .replace(/(^|[\s，,。！？!?；;、：:])(?:(?:嗯+|啊+|额+|呃+|哦+|那个|就是说|然后呢|对吧|怎么说呢)(?=$|[\s，,。！？!?；;、：:])[\s，,、]*)+/gu, '$1')
    .replace(/[，。；、！？：,;!?]|\.(?=\s|$)|\n/g,
    m => level > 1 || random() < 0.5 ? ' ' : m)
    .replace(new RegExp([...words.keys()].join('|'), 'g'), m => random() < level / 3 ? words.get(m) : m)
    .replace(/\s+/g, ' ').trim().replace(/«(\d+)»/g, (_, i) => pieces[+i]);
  if (level === 3) result = '我想说的是 ' + result;
  return result;
}

export function oralVariants(text, random = randomFor(42)) {
  const count = random() < 0.5 ? 2 : 3;
  const seen = new Set([text]);
  const output = [];
  for (let level = 1; level <= count; ++level) {
    let x = loosen(text, level, random);
    if (!x || !sameEntities(x, text)) x = text;
    const base = x;
    for (const prefix of ['我这边想说 ', '具体来说 ', '我的意思是 ']) {
      if (!seen.has(x)) break;
      x = prefix + base;
    }
    if (!sameEntities(x, text) || seen.has(x)) throw new Error('变体校验失败');
    seen.add(x);
    output.push(x);
  }
  return output;
}

export function example(x, y, sourceId, variant) {
  return { messages: [{ role: 'system', content: SYSTEM }, { role: 'user', content: x },
    { role: 'assistant', content: y }], meta: { sourceId, variant } };
}

export function buildDataset(rows, feedback = [], seed = 42) {
  const random = randomFor(seed);
  const groups = new Map(), ids = new Set();
  let rejected = 0;
  function group(text, id) {
    const key = keyOf(text);
    if (!groups.has(key)) {
      const sourceId = String(id || idFor(text));
      if (ids.has(sourceId)) throw new Error('sourceId 对应多个目标');
      ids.add(sourceId);
      groups.set(key, { sourceId, y: text, handtyped: false, edits: [] });
    }
    return groups.get(key);
  }
  for (const row of rows) {
    const text = sanitizePrompt(row?.text);
    if (text) group(text, row.id).handtyped = true;
    else rejected++;
  }
  for (const row of feedback) {
    const clean = value => sanitizePrompt(value, { feedback: true });
    const x = clean(row?.cleanedText), y = clean(row?.finalText);
    // Edits containing new entities would train the model to hallucinate them.
    if (!x || !y || !sameEntities(x, y)) { rejected++; continue; }
    group(y).edits.push(x);
  }
  const all = shuffled([...groups.values()], random);
  const eligible = all.filter(g => !g.edits.length);
  const count = Math.min(eligible.length, Math.max(0, all.length - 1), Math.max(1, Math.round(all.length * 0.12)));
  const holdout = new Set(eligible.slice(0, count));
  function generate(validation) {
    const output = [], originals = [];
    for (const g of all) {
      if (holdout.has(g) !== validation) continue;
      const { sourceId, y } = g;
      if (g.handtyped) {
        oralVariants(y, random).forEach((x, i) => output.push(example(x, y, sourceId, 'oral-' + (i + 1))));
        originals.push(example(y, y, sourceId, 'identity'));
      }
      for (const x of g.edits) {
        for (let i = 0; i < 3; ++i) output.push(example(x, y, sourceId, 'feedback'));
      }
    }
    const unchanged = output.filter(row => row.messages[1].content === row.messages[2].content).length;
    const identityCount = Math.max(0, Math.round((output.length * 0.15 - unchanged) / 0.85));
    output.push(...shuffled(originals, random).slice(0, identityCount));
    return shuffled(output, random);
  }
  const train = generate(false), val = generate(true);
  const both = train.concat(val);
  const stats = { seed, sources: all.length, trainSources: all.length - count, valSources: count,
    train: train.length, val: val.length, rejected, feedbackRows: both.filter(r => r.meta.variant === 'feedback').length,
    identityRows: both.filter(r => r.messages[1].content === r.messages[2].content).length };
  return { train, val, stats };
}

async function load(file) {
  const rows = [];
  for await (const line of readLines(file)) rows.push(JSON.parse(line));
  return rows;
}
export async function buildFiles({ input, feedback, out = dataDir, seed = 42 }) {
  if (!Number.isSafeInteger(seed)) throw new Error('无效种子');
  const rows = await load(input ?? join(out, 'handtyped_clean.jsonl'));
  const edits = feedback ? await load(feedback) : [];
  const { train, val, stats } = buildDataset(rows, edits, seed);
  await save(out, 'train.jsonl', train);
  await save(out, 'val.jsonl', val);
  await save(out, 'dataset_stats.json', stats);
  return stats;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { seed: { type: 'string', default: '42' }, input: { type: 'string' },
    feedback: { type: 'string' }, out: { type: 'string' }, 'no-feedback': { type: 'boolean' } } });
  const voice = process.env.DESKDUO_VOICE_DIR || (process.env.LOCALAPPDATA && join(process.env.LOCALAPPDATA, 'DeskDuo', 'voice'));
  const path = voice && safePath(join(voice, 'edit-feedback.jsonl'));
  const feedback = values['no-feedback'] ? undefined : values.feedback ?? (path && existsSync(path) ? path : undefined);
  buildFiles({ ...values, feedback, seed: Number(values.seed) }).then(stats => console.log(JSON.stringify(stats)))
    .catch(() => { console.error('配对失败，请检查参数、输入格式及目录权限。'); process.exitCode = 1; });
}
