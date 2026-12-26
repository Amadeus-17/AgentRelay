import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const dataDir = join(dirname(fileURLToPath(import.meta.url)), 'data');
export const numbered = /(?:^|[\s，。；])(?:[（(]?\d{1,2}[）)、]|[一二三四五六七八九十]+、|\d{1,2}\.(?!\d))/u;
const sensitive = /sk-|ghp_|github_pat_|bearer\s|passw(?:or)?d|cookie|(?:token|authorization|proxy)["']?\s*[:=]|secret|-----BEGIN|api[_ -]?key|密码|口令|令牌|私钥|代理(?:地址|端口|配置|服务器)|(?:https?|all)_proxy|socks\d?:\/\/|:\/\/[^/\s]+@|[\w.+-]{1,128}@[\w.-]+\.[a-z]{2,}|(?<!\d)1[3-9]\d{9}(?!\d)/i;
const injection = /#\s*AGENTS\b|<\s*\/?(?:environment_context|system(?:-reminder)?|developer|permissions instructions|instructions|turn_aborted|user_instructions|skills_instructions|ide_opened_file|tool_result|context|untrusted_text|additional_metadata|user_settings_change|user_request|attached_files|collaboration_mode|app-context)\b|#\s*(?:Context from my IDE|Files mentioned by the user)|(?:^|\n)\s*(?:You are (?:Codex|ChatGPT)|(?:SYSTEM|DEVELOPER):)|<\|/i;
const shortReply = /^(?:(?:好的?|继续|确认|可以|重连|同意|收到|明白|没问题|是的?|请继续|执行|开始|ok|选择?第?[一二三四五六七八九十\dX]+种(?:方案)?)[\s。！!，,、.]*?)+$/iu;

export function redact(text) {
  return text.replace(/@\[([^\]\n]*)\](?:\([^)\n]*\))?/g, ' ')
    .replace(/(?:[a-z]:[\\/]users[\\/]|\/home\/)[^\\/\s，。；、：！？“”"'<>()[\]{}]+(?: +[\w.-]+(?=[\\/"']| +[\w.-]+[\\/]))*/gi, '<USER_HOME>')
    .replace(/(?<!\d)(?:\d{1,3}\.){3}\d{1,3}(?!\d)/g, ip =>
      ip === '127.0.0.1' || ip.split('.').some(part => +part > 255) ? ip : '<IP>')
    .normalize('NFC').replace(/\r\n?/g, '\n').replace(/[^\S\n]+/g, ' ')
    .replace(/ *\n+ */g, '\n').trim();
}

export function inspectPrompt(input, { codex = false, feedback = false } = {}) {
  if (typeof input !== 'string' || !input.trim()) return { reason: 'empty' };
  const raw = input.trim();
  if (raw.length > 16384) return { reason: 'long' };
  if ((codex && raw.startsWith('<')) || injection.test(raw)) return { reason: 'injection' };
  if (sensitive.test(raw.normalize('NFKC').replace(/[\u200b-\u200d\ufeff]/g, ''))) return { reason: 'sensitive' };
  if (/```|~~~/.test(raw)) return { reason: 'code' };
  if (/Traceback|at Object\.|\bError:/i.test(raw) && raw.split('\n').length > 3) return { reason: 'log' };
  const text = redact(raw);
  if (/^(?:(?:https?:\/\/|www\.)\S+\s*)+$/i.test(text)) return { reason: 'url' };
  const chars = Array.from(text).length;
  if (chars > 400) return { reason: 'long' };
  if (shortReply.test(text)) return { reason: 'reply' };
  if (chars < (feedback ? 1 : 8)) return { reason: 'short' };
  return { text, chars };
}

export const sanitizePrompt = (input, options) => inspectPrompt(input, options).text ?? null;
export function extractFromText(text) {
  if (typeof text !== 'string') return '';
  const requests = [...text.matchAll(/<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/gi)];
  return (requests.length ? requests.map(match => match[1]).join('\n') : text).trim();
}

function contentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(contentText).filter(Boolean).join('\n');
  return typeof value?.text === 'string' ? value.text : '';
}

export function extractEntry(row, source) {
  if (source === 'antigravity') {
    if (row?.type !== 'USER_INPUT' || row.source === 'SYSTEM_SDK') return undefined;
    return extractFromText(contentText(row.content ?? row.text ?? row.message ?? row.user_input ?? row.data?.content));
  }
  const m = row?.payload;
  if (row?.type !== 'response_item' || m?.type !== 'message' || m.role !== 'user') return undefined;
  return contentText(m.content);
}

export const keyOf = text => text.normalize('NFKC').replace(/\s+/g, ' ').trim();
export const idFor = text => createHash('sha256').update(keyOf(text)).digest('hex').slice(0, 24);

export function pickExamples(rows, limit = 15) {
  const groups = [numbered, /修复|报错|问题|异常|失败|bug|崩溃/i, /希望|需要|添加|实现|增加|支持|功能/, /架构|方案|设计|模块|服务|接口|如何|为什么/];
  const sorted = [...rows].sort((a, b) => Math.abs(a.chars - 80) - Math.abs(b.chars - 80));
  const buckets = groups.map(pattern => sorted.filter(row => pattern.test(row.text)));
  const chosen = new Set();
  while (chosen.size < limit) {
    const before = chosen.size;
    for (const bucket of buckets) {
      const row = bucket.find(item => !chosen.has(item.text));
      if (row) chosen.add(row.text);
      if (chosen.size === limit) break;
    }
    if (chosen.size === before) break;
  }
  for (const row of sorted) {
    if (chosen.size >= limit) break;
    chosen.add(row.text);
  }
  return [...chosen];
}

export function safePath(path) {
  const full = resolve(path);
  if (/(?:^|[\\/])(?:\.claude|claude\.md)(?:[\\/]|$)/i.test(full)) throw new Error('禁止的路径');
  return full;
}
async function* transcripts(root, source, level = 0) {
  const dir = safePath(root);
  if (!(await lstat(dir).catch(e => { if (e.code !== 'ENOENT') throw e; }))?.isDirectory()) return;
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name, 'en'))) {
    if (/^(\.claude|claude\.md)$/i.test(entry.name) || entry.isSymbolicLink()) continue;
    const path = join(dir, entry.name);
    if (source === 'antigravity' && level && entry.name !== ['.system_generated', 'logs', 'transcript.jsonl'][level - 1]) continue;
    if (entry.isDirectory() && (source === 'codex' || level < 3)) yield* transcripts(path, source, level + 1);
    if (entry.isFile() && (source === 'codex' ? /\.jsonl$/i.test(entry.name) : level === 3)) yield path;
  }
}

export async function* readLines(file) {
  const input = createReadStream(safePath(file), { encoding: 'utf8' });
  try {
    for await (const line of createInterface({ input, crlfDelay: Infinity })) {
      if (line.trim()) yield line.replace(/^\uFEFF/, '');
    }
  } finally { input.destroy(); }
}
export async function save(dir, name, value) {
  const target = safePath(join(dir, name));
  await mkdir(dirname(target), { recursive: true });
  const body = name.endsWith('.jsonl') ? value.map(row => JSON.stringify(row) + '\n').join('') : JSON.stringify(value, null, 2) + '\n';
  await writeFile(target, body, { mode: 0o600 });
}

export async function extractCorpus({ agDir, codexDir, out = dataDir }) {
  const rows = [], seen = new Set();
  const stats = { scanned: 0, userEntries: 0, filtered: {}, bySource: { antigravity: 0, codex: 0 } };
  const reject = reason => { stats.filtered[reason] = (stats.filtered[reason] ?? 0) + 1; };
  for (const [source, dir] of [['antigravity', agDir], ['codex', codexDir]]) {
    if (!dir) continue;
    for await (const file of transcripts(dir, source)) {
      for await (const line of readLines(file)) {
        stats.scanned++;
        let entry;
        try { entry = extractEntry(JSON.parse(line), source); } catch { reject('malformed'); continue; }
        if (entry === undefined) { reject('nonUser'); continue; }
        stats.userEntries++;
        const { text, chars, reason } = inspectPrompt(entry, { codex: source === 'codex' });
        if (reason) { reject(reason); continue; }
        const id = idFor(text);
        if (seen.has(id)) { reject('duplicate'); continue; }
        seen.add(id);
        rows.push({ id, source, text, chars });
        stats.bySource[source]++;
      }
    }
  }
  const mean = fn => +(rows.reduce((sum, row) => sum + Number(fn(row)), 0) / (rows.length || 1)).toFixed(4);
  Object.assign(stats, { kept: rows.length, averageChars: mean(r => r.chars),
    numberedRatio: mean(r => numbered.test(r.text)),
    mixedRatio: mean(r => /\p{Script=Han}/u.test(r.text) && /[a-z]/i.test(r.text.replace(/<IP>|<USER_HOME>/g, ''))) });
  await save(out, 'handtyped_clean.jsonl', rows);
  await save(out, 'style_examples.json', pickExamples(rows));
  await save(out, 'corpus_stats.json', stats);
  return stats;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = process.env.USERPROFILE || homedir();
  const { values } = parseArgs({ options: { out: { type: 'string' }, 'ag-dir': { type: 'string' }, 'codex-dir': { type: 'string' } } });
  extractCorpus({ out: values.out, agDir: values['ag-dir'] ?? join(home, '.gemini', 'antigravity', 'brain'),
    codexDir: values['codex-dir'] ?? join(home, '.codex', 'sessions') })
    .then(stats => console.log(JSON.stringify(stats)))
    .catch(() => { console.error('提取失败，请检查输入目录与输出权限。'); process.exitCode = 1; });
}
