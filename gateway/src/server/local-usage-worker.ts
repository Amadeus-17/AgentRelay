import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { parentPort, workerData } from 'node:worker_threads';
import { addUsage, emptyUsage, hourMs, totalTokens, usageHours, type UsageBucket, type UsageConversation, type UsageProject, type UsageTool } from '../shared/local-usage.js';
import { readCatalogue } from './providers/antigravity/catalog.js';
import { defaultConfigPath, installationEnabled, loadConfig } from './providers/antigravity/state.js';
import { newUsageFile, observeUsageLine, projectFromCwd, type UsageFileState } from './local-usage-parser.js';

const chunkBytes = 1024 * 1024;
const maxLine = 8 * chunkBytes;
const refreshMs = 45_000;
const version = 1;
type Source = { key: string; file: string; tool: UsageTool; conversation?: string };
type FileCache = { tool: UsageTool; file: string; identity: string; length: number; mtime: number; offset: number;
  checkpoint: string; state: UsageFileState; conversation?: string };
type Cache = { version: number; files: Record<string, FileCache>; updatedAt: number | null };

async function existing(file: string) {
  try { return await lstat(file); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function codexFiles(directory: string, out: Source[], depth = 0, root = directory) {
  if (depth > 4) return;
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) await codexFiles(file, out, depth + 1, root);
    else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
      out.push({ key: 'codex:' + path.relative(root, file).split(path.sep).join('/'), file, tool: 'codex' });
    }
  }
}

async function antigravityFiles(directory: string): Promise<Source[]> {
  const out: Source[] = [];
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[\da-f-]{36}$/i.test(entry.name)) continue;
    const logs = path.join(directory, entry.name, '.system_generated', 'logs');
    const primary = path.join(logs, 'transcript.jsonl');
    // The full log is another view of most of the same steps.
    const file = (await existing(primary))?.isFile() ? primary : path.join(logs, 'transcript_full.jsonl');
    if ((await existing(file))?.isFile()) out.push({ key: 'antigravity:' + entry.name, file, tool: 'antigravity', conversation: entry.name });
  }
  return out;
}

async function checkpoint(file: string, offset: number) {
  const start = Math.max(0, offset - 1024);
  const data = Buffer.alloc(offset - start);
  const handle = await open(file, 'r');
  try {
    const { bytesRead } = await handle.read(data, 0, data.length, start);
    if (bytesRead !== data.length) throw new Error('Usage file changed during scan');
    return createHash('sha256').update(data).digest('hex');
  } finally { await handle.close(); }
}

async function readFileUsage(source: Source, previous?: FileCache): Promise<FileCache | undefined> {
  const stat = await existing(source.file);
  if (!stat?.isFile() || path.relative(source.file, await realpath(source.file)) !== '') return;
  const identity = `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
  const same = previous?.identity === identity && previous.file === source.file && previous.length <= stat.size;
  if (same && previous.length === stat.size && previous.mtime === stat.mtimeMs) return previous;
  const continued = same && previous.length < stat.size &&
    await checkpoint(source.file, previous.offset) === previous.checkpoint;
  const state = continued ? structuredClone(previous.state) : newUsageFile();
  let offset = continued ? previous.offset : 0;
  let partial: Buffer[] = [];
  let length = 0;
  let skipped = false;
  if (offset < stat.size) {
    const stream = createReadStream(source.file, { start: offset, end: stat.size - 1, highWaterMark: chunkBytes });
    for await (const value of stream) {
      const chunk = value as Buffer;
      let start = 0;
      for (let end = chunk.indexOf(10); end >= 0; end = chunk.indexOf(10, start)) {
        const part = chunk.subarray(start, end);
        if (!skipped && length + part.length <= maxLine) {
          const line = partial.length ? Buffer.concat([...partial, part], length + part.length) : part;
          observeUsageLine(state, source.tool, line);
        }
        offset += length + part.length + 1;
        partial = [];
        length = 0;
        skipped = false;
        start = end + 1;
      }
      const rest = chunk.subarray(start);
      length += rest.length;
      if (length > maxLine) { skipped = true; partial = []; }
      else if (rest.length) partial.push(rest);
    }
  }
  return { tool: source.tool, file: source.file, identity, length: stat.size, mtime: stat.mtimeMs, offset,
    checkpoint: await checkpoint(source.file, offset), state, ...(source.conversation ? { conversation: source.conversation } : {}) };
}

type AntigravityMeta = { project: UsageProject; title?: string };

async function antigravityDirectory(): Promise<Map<string, AntigravityMeta>> {
  const configPath = defaultConfigPath();
  if (!configPath) return new Map();
  const config = await loadConfig(configPath).catch(() => undefined);
  if (!config || !await installationEnabled(config)) return new Map();
  const { items } = await readCatalogue(config);
  return new Map([...items].map(([id, { project, title }]) => {
    const single = project.workspaces?.length === 1 ? project.workspaces[0]
      : project.workspaces?.length ? undefined : project.workspace;
    // A workspace used from both tools should occupy one project segment.
    const resolvedProject = single ? projectFromCwd(single) : { id: 'ag-' + project.id, name: project.name };
    const cleanTitle = typeof title === 'string' && title.trim() ? title.trim().slice(0, 140) : undefined;
    return [id, { project: resolvedProject, ...(cleanTitle ? { title: cleanTitle } : {}) }];
  }));
}

async function readCodexTitles(codexSessionsDir: string): Promise<Map<string, string>> {
  const indexPath = path.join(path.dirname(codexSessionsDir), 'session_index.jsonl');
  const titles = new Map<string, string>();
  try {
    const stat = await existing(indexPath);
    if (!stat?.isFile() || stat.size > 16 * chunkBytes) return titles;
    const raw = await readFile(indexPath, 'utf8');
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const row = JSON.parse(line) as { id?: unknown; thread_name?: unknown };
        if (typeof row.id === 'string' && row.id && typeof row.thread_name === 'string' && row.thread_name.trim()) {
          titles.set(row.id, row.thread_name.trim().slice(0, 140));
        }
      } catch { /* ignore malformed line */ }
    }
  } catch { /* optional index */ }
  return titles;
}

function conversationIdFor(file: FileCache): string | undefined {
  if (file.tool === 'antigravity') return file.conversation;
  if (file.state.session) return file.state.session;
  const match = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i.exec(path.basename(file.file));
  return match?.[1];
}

export class LocalUsageScanner {
  private cache: Cache = { version, files: {}, updatedAt: null };
  private projects = new Map<string, UsageProject>();
  private agTitles = new Map<string, string>();
  private codexTitles = new Map<string, string>();
  private readonly customProjects: boolean;

  constructor(private readonly directory: string, private readonly codex: string, private readonly antigravity: string,
    private readonly readProjects?: () => Promise<Map<string, UsageProject>>) {
    this.customProjects = Boolean(readProjects);
  }

  private get file() { return path.join(this.directory, 'local-usage-v1.json'); }

  private async refreshMeta() {
    if (this.customProjects && this.readProjects) {
      const next = await this.readProjects().catch(() => undefined);
      if (next?.size) this.projects = next;
    } else {
      const meta = await antigravityDirectory().catch(() => undefined);
      if (meta?.size) {
        this.projects = new Map([...meta].map(([id, entry]) => [id, entry.project]));
        this.agTitles = new Map([...meta].flatMap(([id, entry]) => entry.title ? [[id, entry.title] as [string, string]] : []));
      }
    }
    const codexNames = await readCodexTitles(this.codex).catch(() => undefined);
    if (codexNames?.size) this.codexTitles = codexNames;
  }

  async load() {
    try {
      const stat = await existing(this.file);
      if (!stat?.isFile() || stat.size > 100 * chunkBytes) return;
      const saved = JSON.parse(await readFile(this.file, 'utf8')) as Cache;
      if (saved.version === version && saved.files && typeof saved.files === 'object') this.cache = saved;
    } catch { /* A damaged derived cache can be rebuilt from the original logs. */ }
    await this.refreshMeta();
  }

  snapshot() {
    const combined = new Map<string, UsageBucket>();
    const conversations = new Map<string, UsageConversation>();
    const conversationHours = new Map<string, UsageConversation & { hour: number }>();
    const cutoff = Date.now() - (usageHours + 48) * hourMs;
    for (const file of Object.values(this.cache.files)) {
      const project = file.tool === 'codex' ? projectFromCwd(file.state.cwd) :
        this.projects.get(file.conversation ?? '') ?? { id: 'ag-unassigned', name: '未归类' };
      const conversationId = conversationIdFor(file);
      const title = conversationId
        ? (file.tool === 'codex' ? this.codexTitles.get(conversationId) : this.agTitles.get(conversationId))
        : undefined;
      for (const { hour, model, counts } of Object.values(file.state.buckets)) {
        if (!counts.calls && !counts.turns) continue;
        const key = `${hour}\0${file.tool}\0${project.id}\0${model ?? ''}`;
        const current = combined.get(key);
        if (current) addUsage(current, counts);
        else combined.set(key, { hour, tool: file.tool, project, model, ...counts });

        if (!conversationId) continue;
        const convKey = `${file.tool}\0${conversationId}`;
        const updatedAt = Math.max(file.mtime || 0, hour);
        const existingConv = conversations.get(convKey);
        if (existingConv) {
          addUsage(existingConv, counts);
          if (updatedAt > existingConv.updatedAt) existingConv.updatedAt = updatedAt;
          if (!existingConv.title && title) existingConv.title = title;
        } else {
          conversations.set(convKey, {
            conversationId,
            tool: file.tool,
            ...(title ? { title } : {}),
            project,
            updatedAt,
            ...addUsage(emptyUsage(), counts),
          });
        }
        if (hour >= cutoff) {
          const hourKey = `${hour}\0${convKey}`;
          const existingHour = conversationHours.get(hourKey);
          if (existingHour) {
            addUsage(existingHour, counts);
            if (updatedAt > existingHour.updatedAt) existingHour.updatedAt = updatedAt;
          } else {
            conversationHours.set(hourKey, {
              hour,
              conversationId,
              tool: file.tool,
              ...(title ? { title } : {}),
              project,
              updatedAt,
              ...addUsage(emptyUsage(), counts),
            });
          }
        }
      }
    }
    const ranked = [...conversations.values()]
      .filter(row => totalTokens(row) > 0)
      .sort((a, b) => totalTokens(b) - totalTokens(a) || b.updatedAt - a.updatedAt)
      .slice(0, 120);
    return {
      updatedAt: this.cache.updatedAt,
      buckets: [...combined.values()],
      conversations: ranked,
      conversationHours: [...conversationHours.values()],
    };
  }

  async scan(progress = () => {}) {
    await this.refreshMeta();
    const scopes: Array<[UsageTool, string]> = [['codex', this.codex], ['antigravity', this.antigravity]];
    let changed = false;
    let lastProgress = Date.now();
    let unavailable = false;
    for (const [tool, root] of scopes) {
      let files: Source[] = [];
      try {
        const dir = await existing(root);
        if (dir?.isDirectory()) {
          if (tool === 'codex') await codexFiles(await realpath(root), files);
          else files = await antigravityFiles(await realpath(root));
        }
      } catch { unavailable = true; continue; }
      const seen = new Set<string>();
      files.sort((a, b) => b.file.localeCompare(a.file));
      for (const source of files) {
        if (seen.has(source.key)) continue;
        seen.add(source.key);
        try {
          const legacyKey = 'codex:' + path.basename(source.file);
          const legacy = source.tool === 'codex' ? this.cache.files[legacyKey] : undefined;
          const before = this.cache.files[source.key] ?? (legacy?.file === source.file ? legacy : undefined);
          const next = await readFileUsage(source, before);
          if (next && this.cache.files[source.key] !== next) { this.cache.files[source.key] = next; changed = true; }
        } catch { unavailable = true; }
        if (Date.now() - lastProgress > 2000 && this.cache.updatedAt === null) {
          lastProgress = Date.now();
          progress();
        }
      }
      for (const [key, record] of Object.entries(this.cache.files)) {
        if (record.tool === tool && !seen.has(key)) { delete this.cache.files[key]; changed = true; }
      }
    }
    this.cache.updatedAt = Date.now();
    if (changed) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const staging = this.file + '.pending';
      await writeFile(staging, JSON.stringify(this.cache), { mode: 0o600 });
      await rename(staging, this.file);
    }
    return !unavailable;
  }
}

if (parentPort) {
  const port = parentPort;
  const opts = workerData as { directory: string; codexHome: string; home?: string };
  const scanner = new LocalUsageScanner(opts.directory, path.join(opts.codexHome, 'sessions'),
    path.join(opts.home ?? os.homedir(), '.gemini', 'antigravity', 'brain'));
  let pending = false;
  let last = 0;
  let timer: ReturnType<typeof setTimeout>;
  function publish(status: 'indexing' | 'ready' | 'unavailable') {
    port.postMessage({ ...scanner.snapshot(), status });
  }
  async function refresh() {
    if (pending || Date.now() - last < 2000) return;
    pending = true;
    clearTimeout(timer);
    try { publish(await scanner.scan(() => publish('indexing')) ? 'ready' : 'unavailable'); }
    catch { publish('unavailable'); }
    finally { pending = false; last = Date.now(); timer = setTimeout(refresh, refreshMs); }
  }
  void scanner.load().then(() => { publish('indexing'); return refresh(); });
  port.on('message', () => { void refresh(); });
}
