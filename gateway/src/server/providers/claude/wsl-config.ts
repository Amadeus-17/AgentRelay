import path from 'node:path';
import { createHash } from 'node:crypto';
import type { ClaudePermissionMode, ClaudeProject } from '../../../shared/claude.js';
import { ClaudeError, permissionMode, readJson, record } from './state.js';
import { normalizeClaudeProxy } from './launch-safety.js';

export interface WslConfiguration {
  runtime: 'wsl';
  enabled: boolean;
  wsl: { distribution: string; user: string; nodeExecutable?: string };
  executable?: string;
  claudeHome?: string;
  proxy?: string;
  projects: ClaudeProject[];
  defaultPermissionMode: ClaudePermissionMode;
}
export type RuntimeConfiguration = { runtime: 'native'; enabled: boolean } | WslConfiguration;
const configError = (message: string): never => { throw new ClaudeError(503, 'configuration_invalid', message); };

/** Linux paths stay case sensitive and are never resolved with Windows path APIs. */
export function linuxPath(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.length > 4096 ||
      /[\\\x00-\x1f\x7f]/.test(value) || value.split('/').some(part => part === '.' || part === '..')) {
    return configError(label + ' 必须是 WSL 中的 Linux 绝对路径，不能填写 Windows 路径、~ 或命令参数。');
  }
  return value.length > 1 ? value.replace(/\/+$/, '') : value;
}
export function parseWslConfiguration(value: unknown): WslConfiguration {
  const raw = record(value), wsl = record(raw.wsl);
  if (raw.runtime !== 'wsl') return configError('WSL 运行环境配置无效。');
  if (typeof wsl.distribution !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_. -]{0,127}$/.test(wsl.distribution)
      || wsl.distribution.trim() !== wsl.distribution) return configError('请填写确切的 WSL 发行版名称。');
  if (typeof wsl.user !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.-]{0,63}\$?$/.test(wsl.user)) {
    return configError('请明确填写运行 Claude Desktop 的 WSL 用户名。');
  }
  const nodeExecutable = wsl.nodeExecutable === undefined || wsl.nodeExecutable === '' ? undefined
    : linuxPath(wsl.nodeExecutable, 'Node 程序路径');
  const executable = raw.executable === undefined || raw.executable === '' ? undefined : linuxPath(raw.executable, 'Claude 程序路径');
  const claudeHome = raw.claudeHome === undefined || raw.claudeHome === '' ? undefined : linuxPath(raw.claudeHome, 'Claude 配置目录');
  if (claudeHome) return configError('WSL 隔离模式使用当前用户的 ~/.claude，请清除自定义 Claude 配置目录。');
  const proxy = normalizeClaudeProxy(raw.proxy);
  if (executable && /\.(?:exe|cmd|bat|ps1)$/i.test(executable)) return configError('请选择 WSL 中的 Linux Claude CLI，不能使用 Windows 程序。');
  if (nodeExecutable && /\.(?:exe|cmd|bat|ps1)$/i.test(nodeExecutable)) return configError('请选择 WSL 中的 Linux Node，不能使用 Windows 程序。');
  if (!Array.isArray(raw.projects) || raw.projects.length > 128) return configError('WSL 项目列表无效。');
  const ids = new Set<string>(), directories = new Set<string>();
  const projects = raw.projects.map(item => {
    const project = record(item);
    if (typeof project.id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(project.id) || ids.has(project.id)) {
      return configError('WSL 项目标识无效或重复。');
    }
    const cwd = linuxPath(project.cwd, '项目目录');
    if (cwd === '/') return configError('不能授权整个 Linux 根目录，请选择具体项目。');
    if (directories.has(cwd)) return configError('WSL 项目目录重复。');
    ids.add(project.id); directories.add(cwd);
    const name = typeof project.name === 'string' && project.name.trim() ? project.name.trim().slice(0, 160) : path.posix.basename(cwd) || cwd;
    return { id: project.id, name, cwd };
  });
  return { runtime: 'wsl', enabled: raw.enabled === true, wsl: { distribution: wsl.distribution, user: wsl.user,
    ...(nodeExecutable ? { nodeExecutable } : {}) }, projects,
    defaultPermissionMode: permissionMode(raw.defaultPermissionMode),
    ...(executable ? { executable } : {}), ...(proxy ? { proxy } : {}) };
}
export async function readRuntimeConfiguration(dataDir: string): Promise<RuntimeConfiguration> {
  let raw: Record<string, unknown>;
  try { raw = record(await readJson(path.join(dataDir, 'claude', 'config.json'))); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { runtime: 'native', enabled: false };
    return configError('Claude 配置无法读取，请在 Windows 托盘重新保存设置。');
  }
  if (raw.runtime === undefined || raw.runtime === 'native') return { runtime: 'native', enabled: raw.enabled === true };
  if (raw.runtime !== 'wsl') return configError('未知的 Claude 运行环境，请在 Windows 托盘重新选择。');
  return parseWslConfiguration(raw);
}
export function wslIdentity(dataDir: string, config: WslConfiguration): string {
  return createHash('sha256').update(JSON.stringify([path.resolve(dataDir), config.wsl.distribution, config.wsl.user])).digest('hex');
}
export function wslRuntimeKey(config: WslConfiguration): string {
  return JSON.stringify([config.wsl.distribution, config.wsl.user, config.wsl.nodeExecutable ?? '']);
}

/** Shared host/worker identity for a specific WSL conversation environment. */
export function wslViewKey(installationId: string, config: WslConfiguration): string {
  return createHash('sha256').update(JSON.stringify([installationId, config.claudeHome ?? '',
    config.executable ?? '', config.wsl.nodeExecutable ?? '', config.proxy ?? ''])).digest('hex');
}
