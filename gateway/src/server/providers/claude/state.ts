import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { claudeEffortLevels, type ClaudeEffort, type ClaudePermissionMode, type ClaudeProject } from '../../../shared/claude.js';
import { assertLocalPath, pathWithin } from '../../file-access.js';
import { normalizeClaudeProxy, resolveWslGuard, ClaudeLaunchError } from './launch-safety.js';

export const provider = 'claude' as const;
export const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
export const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
export class ClaudeError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
export function fail(status: number, code: string, message: string): never { throw new ClaudeError(status, code, message); }
export function parseId(value: unknown): string {
  return typeof value === 'string' && uuid.test(value) ? value.toLowerCase()
    : fail(422, 'invalid_id', '会话或操作标识无效。');
}
export function permissionMode(value: unknown, fallback: ClaudePermissionMode = 'default'): ClaudePermissionMode {
  if (value === undefined) return fallback;
  if (value === 'default' || value === 'acceptEdits' || value === 'plan') return value;
  return fail(422, 'invalid_permission_mode', '仅支持标准审批、自动接受编辑或计划模式。');
}
export function isClaudeModelId(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 160 && /^[a-zA-Z0-9][a-zA-Z0-9._:/+@-]*(?:\[1m\])?$/i.test(value);
}
export function modelName(value: unknown, fallback = ''): string {
  if (value === undefined || value === '') return fallback;
  if (isClaudeModelId(value)) return value;
  return fail(422, 'invalid_model', '模型名称无效。');
}
export function effortLevel(value: unknown, model: string, fallback: ClaudeEffort = 'default'): ClaudeEffort {
  const levels = claudeEffortLevels(model);
  if (value === undefined) return levels.find(level => level === fallback) ?? 'default';
  if (value === 'default') return value;
  return levels.find(level => level === value) ?? fail(422, 'invalid_effort', '此模型不支持选定的推理强度，请选择默认。');
}
export function promptText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 100_000 || value.includes('\0')) {
    return fail(422, 'invalid_prompt', '请输入 1 到 100000 字符的消息。');
  }
  return value;
}
export function pageSize(value: unknown, fallback = 40): number {
  if (value === undefined) return fallback;
  if (typeof value === 'string' && /^\d{1,3}$/.test(value) && Number(value) >= 1 && Number(value) <= 100) return Number(value);
  return fail(400, 'invalid_limit', '分页条数应为 1 到 100。');
}
export function cursorString(value: unknown): string | undefined {
  if (value === undefined) return;
  if (typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,1000}$/.test(value)) return value;
  return fail(400, 'invalid_cursor', '分页标记无效。');
}
export function samePath(a: string, b: string): boolean {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}
export async function readJson(file: string, maxBytes = 256 * 1024): Promise<unknown> {
  for (let attempt = 0; ; attempt++) {
    try {
      const stat = await fs.lstat(file);
      if (!stat.isFile() || stat.size > maxBytes) throw new Error('Invalid local data file');
      return JSON.parse(await fs.readFile(file, 'utf8'));
    } catch (error) {
      if (process.platform !== 'win32' || path.basename(file) !== 'config.json' || attempt >= 2 ||
          !['EPERM', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await sleep(30 * (2 ** attempt));
    }
  }
}
export async function writeJson(file: string, value: unknown, exclusive = false): Promise<void> {
  const directory = path.dirname(file);
  await fs.mkdir(directory, { recursive: true, mode: 0o700 });
  const temp = file + '.' + randomUUID() + '.tmp';
  const handle = await fs.open(temp, 'wx', 0o600);
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync(); } finally { await handle.close(); }
  try {
    if (exclusive) await fs.link(temp, file);
    else await fs.rename(temp, file);
  } finally { await fs.unlink(temp).catch(() => {}); }
}
export interface ClaudeConfig {
  enabled: boolean;
  /** WSL only. An empty list discovers projects from native transcripts. */
  discoverProjects?: boolean;
  proxy?: string;
  wslHome?: string;
  executable?: string;
  claudeHome: string;
  projects: ClaudeProject[];
  defaultPermissionMode: ClaudePermissionMode;
}
export function nativeClaudeRuntimeKey(dataDir: string, config: ClaudeConfig): string {
  return createHash('sha256').update(JSON.stringify([dataDir, 'native', config.claudeHome, config.executable ?? '', config.proxy ?? ''])).digest('hex');
}
export async function loadClaudeConfig(dataDir: string): Promise<ClaudeConfig> {
  const defaults: ClaudeConfig = { enabled: false, projects: [], defaultPermissionMode: 'default',
    claudeHome: path.resolve(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')) };
  let raw: Record<string, unknown>;
  try { raw = record(await readJson(path.join(dataDir, 'claude', 'config.json'))); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return defaults; throw error; }
  if (raw.enabled !== true) return defaults;
  const projects: ClaudeProject[] = [];
  const ids = new Set<string>();
  for (const item of Array.isArray(raw.projects) ? raw.projects.slice(0, 128) : []) {
    const project = record(item);
    if (typeof project.id !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(project.id) || ids.has(project.id) ||
      typeof project.cwd !== 'string' || !path.isAbsolute(project.cwd)) continue;
    try {
      assertLocalPath(project.cwd);
      const cwd = await fs.realpath(project.cwd);
      if (cwd === path.parse(cwd).root || pathWithin(path.resolve(dataDir), cwd) ||
          !(await fs.stat(cwd)).isDirectory()) continue;
      projects.push({ id: project.id, cwd, name: typeof project.name === 'string' && project.name.trim()
        ? project.name.trim().slice(0, 160) : path.basename(cwd) || cwd });
      ids.add(project.id);
    } catch { /* Missing project directories are unavailable, never broaden to their parent. */ }
  }
  const executable = typeof raw.executable === 'string' && raw.executable.trim() ? raw.executable.trim() : undefined;
  const proxy = normalizeClaudeProxy(raw.proxy);
  if (executable && (!path.isAbsolute(executable) || executable.includes('\0'))) throw new Error('CLI path must be absolute');
  if (raw.claudeHome !== undefined && (typeof raw.claudeHome !== 'string' || !path.isAbsolute(raw.claudeHome))) {
    throw new Error('Claude home must be absolute');
  }
  return { ...defaults, enabled: true, projects, defaultPermissionMode: permissionMode(raw.defaultPermissionMode),
    ...(proxy ? { proxy } : {}),
    ...(executable ? { executable } : {}),
    ...(typeof raw.claudeHome === 'string' ? { claudeHome: raw.claudeHome } : {}) };
}
export interface ClaudeCommand { command: string; args: string[] }
export async function resolveClaudeCommand(config: ClaudeConfig): Promise<ClaudeCommand | undefined> {
  if (config.wslHome) {
    try { return { command: await resolveWslGuard(config.wslHome, config.executable), args: [] }; }
    catch (error) {
      if (error instanceof ClaudeLaunchError) throw new ClaudeError(409, error.code, error.message);
      throw error;
    }
  }
  const names = process.platform === 'win32' ? ['claude.exe'] : ['claude'];
  const candidates = config.executable ? [config.executable] : [
    ...names.map(name => path.join(os.homedir(), '.local', 'bin', name)),
    ...(process.env.PATH || '').split(path.delimiter).filter(dir => path.isAbsolute(dir)).flatMap(dir => names.map(name => path.join(dir, name))),
    ...(process.env.APPDATA ? [
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
      path.join(process.env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'),
    ] : []),
  ];
  for (const candidate of candidates) {
    if (/\.(cmd|bat|ps1)$/i.test(candidate) || !config.executable && /^\/mnt\/[a-z](?:\/|$)/i.test(candidate)) continue;
    try {
      const real = await fs.realpath(candidate);
      if (!config.executable && /^\/mnt\/[a-z](?:\/|$)/i.test(real)) continue;
      if (!(await fs.stat(real)).isFile()) continue;
      if (/\.m?js$/i.test(real)) return { command: process.execPath, args: [real] };
      if (process.platform === 'win32' && !/\.exe$/i.test(real)) continue;
      if (process.platform !== 'win32') {
        // WSL can inherit Windows PATH entries. Keep the Linux provider on a
        // Linux CLI; never accidentally launch a Windows interop executable.
        if (/\.(exe|cmd|bat|ps1)$/i.test(real)) continue;
        const handle = await fs.open(real, 'r');
        const magic = Buffer.alloc(2);
        try { await handle.read(magic, 0, magic.length, 0); } finally { await handle.close(); }
        if (magic.toString('ascii') === 'MZ') continue;
      }
      await fs.access(real, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
      return { command: real, args: [] };
    } catch { /* Try the next known local installation. */ }
  }
  return undefined;
}
