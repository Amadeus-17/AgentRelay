#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const modes = new Set(['default', 'acceptEdits', 'plan']);
const limit = 128 * 1024;
const mode = value => { if (!modes.has(value)) throw Error('权限只能是 default、acceptEdits 或 plan。'); return value; };
const clean = value => typeof value === 'string' && !/[\x00-\x1f"\r\n]/u.test(value);
const full = value => clean(value) && path.isAbsolute(value);

export function linuxPath(value) {
  if (typeof value !== 'string' || !value.startsWith('/') || value.startsWith('//') || value.length > 4096 ||
    /[\x00-\x1f\x7f-\x9f\\]/u.test(value) || value.split('/').some(part => part === '.' || part === '..'))
    throw Error('请使用 Linux 绝对路径，不填写 Windows 路径、~ 或 . / .. 路径段。');
  return value.replace(/\/+$/u, '') || '/';
}
const linuxExecutable = value => {
  const result = linuxPath(value);
  if (/\.(exe|cmd|bat|ps1)$/iu.test(result)) throw Error('WSL 必须使用 Linux 程序，不能选择 Windows 可执行文件。');
  return result;
};
const validDistribution = value => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_. -]{0,127}$/u.test(value) && value === value.trim();
const validUser = value => typeof value === 'string' && value === value.trim() && /^[A-Za-z_][A-Za-z0-9_.-]{0,63}\$?$/u.test(value);

export function isExecutable(file) {
  return full(file) && (path.extname(file).toLowerCase() === '.exe' || path.basename(file).toLowerCase() === 'cli.js') &&
    fs.existsSync(file) && fs.statSync(file).isFile();
}

export function discoverExecutable(env = process.env) {
  const home = env.USERPROFILE || os.homedir();
  const candidates = [path.join(home, '.local', 'bin', 'claude.exe')];
  for (const directory of (env.PATH || '').split(path.delimiter).map(item => item.trim().replace(/^"|"$/gu, ''))) {
    if (full(directory)) candidates.push(path.join(directory, 'claude.exe'));
  }
  if (env.APPDATA) candidates.push(
    path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe'),
    path.join(env.APPDATA, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js'));
  return candidates.find(file => isExecutable(file)) || '';
}

export function loadConfig(dataDirectory) {
  if (!full(dataDirectory)) throw Error('--data-dir 必须是绝对目录。');
  const file = path.join(dataDirectory, 'claude', 'config.json');
  if (!fs.existsSync(file)) return { file, snapshot: null, value: { enabled: false, projects: [], defaultPermissionMode: 'default' } };
  if (fs.statSync(file).size > limit) throw Error('Claude 配置文件超过 128 KiB。');
  const snapshot = fs.readFileSync(file, 'utf8');
  const value = JSON.parse(snapshot.replace(/^\uFEFF/u, ''));
  if (!value || Array.isArray(value) || typeof value !== 'object') throw Error('Claude 配置必须是 JSON 对象。');
  return { file, snapshot, value };
}

function normalizedDirectory(value, requireExists = true) {
  if (!full(value)) throw Error('目录不是绝对路径：' + value);
  const exists = fs.statSync(value, { throwIfNoEntry: false })?.isDirectory();
  if (!exists && requireExists) throw Error('目录不存在：' + value);
  return exists ? fs.realpathSync.native(value) : path.resolve(value);
}

export function updateConfig(input, changes) {
  const next = { ...input };
  next.runtime = changes.runtime ?? next.runtime ?? 'native';
  if (next.runtime !== 'native' && next.runtime !== 'wsl') throw Error('运行环境只能是 native 或 wsl。');
  const isWsl = next.runtime === 'wsl';
  if (changes.enabled !== undefined) next.enabled = changes.enabled;
  if (next.enabled === undefined) next.enabled = false;
  if (typeof next.enabled !== 'boolean') throw Error('enabled 必须为布尔值。');
  next.proxy = changes.proxy ?? next.proxy ?? 'http://127.0.0.1:7890';
  const endpoint = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/?$/i.exec(next.proxy);
  if (!endpoint || Number(endpoint[2]) > 65535 || isWsl && (endpoint[1] === '[::1]' || endpoint[2] !== '7890')) {
    throw Error('请填写有效的本机 HTTP 代理。WSL 隔离包装使用 127.0.0.1:7890。');
  }
  if (isWsl) {
    if (next.wsl !== undefined && (!next.wsl || Array.isArray(next.wsl) || typeof next.wsl !== 'object')) throw Error('wsl 必须是对象。');
    const wsl = next.wsl = { ...next.wsl };
    if (changes.wslDistribution !== undefined) wsl.distribution = changes.wslDistribution;
    if (changes.wslUser !== undefined) wsl.user = changes.wslUser;
    if (changes.wslNode !== undefined) {
      if (!changes.wslNode) delete wsl.nodeExecutable;
      else wsl.nodeExecutable = linuxExecutable(changes.wslNode);
    }
    if (!validDistribution(wsl.distribution)) throw Error('请明确填写 WSL 发行版名称。');
    if (!validUser(wsl.user)) throw Error('请明确填写运行 Claude Desktop 的 Linux 用户名。');
    if (wsl.nodeExecutable !== undefined) wsl.nodeExecutable = linuxExecutable(wsl.nodeExecutable);
  } else if (changes.wslDistribution !== undefined || changes.wslUser !== undefined || changes.wslNode !== undefined) {
    throw Error('设置 WSL 参数时请同时使用 --runtime wsl。');
  }
  if (changes.executable !== undefined) {
    if (!changes.executable) delete next.executable;
    else if (isWsl) next.executable = linuxExecutable(changes.executable);
    else if (!isExecutable(changes.executable)) throw Error('请选择已有的 native .exe 或官方 npm cli.js，不接受 .cmd/.bat 或命令参数。');
    else next.executable = path.resolve(changes.executable);
  }
  if (changes.claudeHome !== undefined) {
    if (!changes.claudeHome) delete next.claudeHome;
    else next.claudeHome = isWsl ? linuxPath(changes.claudeHome) : normalizedDirectory(changes.claudeHome);
  }
  if (isWsl && next.executable !== undefined) next.executable = linuxExecutable(next.executable);
  if (isWsl && next.claudeHome) throw Error('WSL 隔离模式使用当前 Linux 用户的 ~/.claude，不支持自定义 Claude 配置目录。');
  if (changes.permissionMode !== undefined) next.defaultPermissionMode = mode(changes.permissionMode);
  if (next.defaultPermissionMode === undefined) next.defaultPermissionMode = 'default';
  mode(next.defaultPermissionMode);
  if (!Array.isArray(next.projects)) throw Error('projects 必须为数组。');
  next.projects = changes.clearProjects ? [] : next.projects.map(project => ({ ...project }));
  const comparable = directory => !isWsl && process.platform === 'win32' ? directory.toLowerCase() : directory;
  for (const directory of changes.projects || []) {
    const cwd = isWsl ? linuxPath(directory) : normalizedDirectory(directory);
    if (isWsl && cwd === '/') throw Error('不能授权整个 Linux 根目录。');
    if (!next.projects.some(project => comparable(project.cwd) === comparable(cwd)))
      next.projects.push({ id: randomUUID(), name: (isWsl ? path.posix.basename(cwd) : path.basename(cwd)) || cwd, cwd });
  }
  const ids = new Set(), directories = new Set();
  if (next.projects.length > 64) throw Error('最多允许 64 个项目。');
  for (const project of next.projects) {
    if (!/^[A-Za-z0-9_-]{1,80}$/u.test(project.id || '') || ids.has(project.id)) throw Error('项目 ID 无效或重复。');
    ids.add(project.id);
    if (!clean(project.name) || !project.name.trim() || project.name.length > 200) throw Error('项目名称无效。');
    project.cwd = isWsl ? linuxPath(project.cwd) : normalizedDirectory(project.cwd, next.enabled);
    const key = comparable(project.cwd);
    if (directories.has(key)) throw Error('项目目录重复。');
    directories.add(key);
  }
  if (next.enabled && !isWsl && (!next.projects.length || !(next.executable ? isExecutable(next.executable) : discoverExecutable())))
    throw Error('启用前需要至少一个有效项目，以及已安装或选定的 Claude CLI。');
  return next;
}

export function saveConfig(loaded, value) {
  const body = JSON.stringify(value, null, 2) + '\n';
  if (Buffer.byteLength(body) > limit) throw Error('Claude 配置文件超过 128 KiB。');
  const current = fs.existsSync(loaded.file) ? fs.readFileSync(loaded.file, 'utf8') : null;
  if (current !== loaded.snapshot) throw Error('配置在另一处已更改，请重试读取后保存。');
  fs.mkdirSync(path.dirname(loaded.file), { recursive: true, mode: 0o700 });
  const temporary = loaded.file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, body, { mode: 0o600, flag: 'wx' });
    fs.renameSync(temporary, loaded.file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

export function main(args) {
  const changes = { projects: [] };
  let dataDirectory, help = false;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') { help = true; continue; }
    if (arg === '--clear-projects') { changes.clearProjects = true; continue; }
    if (arg === '--enable' || arg === '--disable') {
      if (changes.enabled !== undefined) throw Error('--enable 和 --disable 只能选择一次。');
      changes.enabled = arg === '--enable'; continue;
    }
    const value = args[++i];
    if (value === undefined || value.startsWith('--')) throw Error('选项缺少值：' + arg);
    if (arg === '--data-dir') dataDirectory = value;
    else if (arg === '--runtime') changes.runtime = value;
    else if (arg === '--wsl-distribution') changes.wslDistribution = value;
    else if (arg === '--wsl-user') changes.wslUser = value;
    else if (arg === '--wsl-node') changes.wslNode = value;
    else if (arg === '--proxy') changes.proxy = value;
    else if (arg === '--executable') changes.executable = value;
    else if (arg === '--claude-home') changes.claudeHome = value;
    else if (arg === '--permission-mode') changes.permissionMode = value;
    else if (arg === '--project') changes.projects.push(value);
    else throw Error('未知选项：' + arg);
  }
  if (help || !args.length) {
    console.log('本机配置 Claude CLI（不读取登录密钥，不调用模型）\n' +
      'node tools/claude/configure.mjs --data-dir <网关绝对数据目录> [--enable|--disable]\n' +
      '  [--executable <claude.exe或cli.js>] [--project <绝对项目目录>]\n' +
      '  [--permission-mode default|acceptEdits|plan] [--claude-home <Claude配置目录>]\n' +
      '  [--runtime native|wsl] [--wsl-distribution <发行版>] [--wsl-user <Linux用户>]\n' +
      '  [--wsl-node <Linux Node绝对路径>] [--clear-projects]\n' +
      '  [--proxy <本机 HTTP 代理，WSL 默认为 http://127.0.0.1:7890>]\n' +
      'WSL 使用当前用户的 ~/.claude；项目留空从会话记录自动发现。保存不会启动模型。\n' +
      '安装版留空 Node 路径会使用随包的 Linux Node，源码运行默认 /usr/bin/node。\n' +
      '只给 --data-dir 时打印本机配置摘要。--project 可重复；原项目会保留。切换环境可明确用 --clear-projects 后添加新路径。');
    return;
  }
  if (!dataDirectory) throw Error('请明确提供 --data-dir，以免写入另一套网关的配置。');
  const loaded = loadConfig(dataDirectory);
  const writing = changes.enabled !== undefined || changes.executable !== undefined || changes.claudeHome !== undefined ||
    changes.permissionMode !== undefined || changes.projects.length > 0 || changes.clearProjects || changes.runtime !== undefined ||
    changes.wslDistribution !== undefined || changes.wslUser !== undefined || changes.wslNode !== undefined || changes.proxy !== undefined;
  const value = writing ? updateConfig(loaded.value, changes) : loaded.value;
  if (writing) saveConfig(loaded, value);
  console.log(JSON.stringify({ saved: writing, configFile: loaded.file, enabled: value.enabled,
    runtime: value.runtime ?? 'native', ...(value.runtime === 'wsl' ? { wsl: value.wsl,
      environmentChecked: false, hint: '保存只验证配置语法；请运行 check-wsl.mjs 检查 WSL 内的 Node、CLI 和项目。' } :
      { executableFound: Boolean(value.executable ? isExecutable(value.executable) : discoverExecutable()) }),
    projects: value.projects, defaultPermissionMode: value.defaultPermissionMode }, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)); } catch (error) { console.error(error.message); process.exitCode = 1; }
}
