import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import type { AgentCommand } from '../shared/agent-command.js';
import { cachedReader } from './cached-read.js';

function commands(entries: Record<string, string>): AgentCommand[] {
  return Object.entries(entries).map(([label, description]) => ({ command: '/' + label, label, description, kind: 'command' }));
}
const antigravity = commands({
  compact: '压缩对话上下文释放空间', plan: '先制定分步计划再执行', goal: '长任务持续推进直到目标达成',
  schedule: '定时或周期执行任务', browser: '调用内置浏览器执行网页操作', 'grill-me': '交互式追问对齐方案细节',
  teamwork: '多 Agent 协同处理复杂任务', learn: '沉淀规则与经验供后续复用', boost: '深度思考与多视角严格校验',
  swarm: '启动多 Agent 协同看板', plugin: '管理插件与扩展',
});
const claude = commands({
  compact: '压缩对话上下文', clear: '清空当前会话上下文', cost: '查看当前会话 token 与费用',
  context: '查看上下文窗口占用', review: '执行代码审查', plan: '切换规划模式', model: '查看或切换模型',
  status: '查看会话状态', help: '查看可用命令',
});
const chatgpt = commands({
  search: '联网搜索最新信息', 'deep-research': '深度调研分析', canvas: '使用 Canvas 协作编辑文档/代码', image: '生成图片',
});
export function chatgptCommands() { return chatgpt; }

const catalogue = cachedReader<AgentCommand[]>(60_000, 1500);
const validName = /^[\p{L}\p{N}_][\p{L}\p{N}_.:-]{0,99}$/u;
const unquote = (value: string) => value.trim().replace(/^(["'])(.*)\1$/, '$2');

// Read just the two display fields, without executing YAML tags or following references.
function skillHeader(text: string): AgentCommand | undefined {
  const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text)?.[1];
  if (!header) return;
  const label = unquote(/^name:[ \t]*(.*)$/m.exec(header)?.[1] ?? '');
  if (!validName.test(label)) return;
  const field = /^description:[ \t]*(.*)$/m.exec(header);
  let line = field?.[1]?.trim() ?? '';
  if (field && (!line || /^[>|][+-]?$/.test(line))) {
    line = /^\r?\n[ \t]+([^\r\n]+)/.exec(header.slice(field.index + field[0].length))?.[1] ?? '';
  }
  const description = unquote(line).replace(/\s+/g, ' ').slice(0, 240) || 'Skill';
  return { command: '/' + label, label, description, kind: 'skill' };
}

async function entries(folder: string) {
  try {
    if (path.relative(folder, await realpath(folder))) return [];
    return await readdir(folder, { withFileTypes: true });
  } catch { return []; }
}
async function skill(folder: string) {
  const file = path.join(folder, 'SKILL.md');
  try {
    const info = await lstat(file);
    if (!info.isFile() || info.nlink > 1 || path.relative(file, await realpath(file))) return;
    const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const actual = await handle.stat();
      if (actual.ino !== info.ino || actual.dev !== info.dev || actual.nlink > 1 || !actual.isFile()) return;
      const buffer = Buffer.alloc(4096);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      return skillHeader(buffer.toString('utf8', 0, bytesRead));
    } finally { await handle.close(); }
  } catch { return; }
}
async function directories(folder: string) {
  return (await entries(folder)).filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => path.join(folder, d.name));
}
async function withSkills(base: AgentCommand[], roots: string[]) {
  const result = new Map(base.map(item => [item.command, item]));
  const folders = (await Promise.all(roots.map(directories))).flat();
  for (let i = 0; i < folders.length; i += 6) {
    for (const item of await Promise.all(folders.slice(i, i + 6).map(skill))) {
      if (item && !result.has(item.command)) result.set(item.command, item);
      if (result.size >= base.length + 60) return [...result.values()];
    }
  }
  return [...result.values()];
}

export function antigravityCommands(home = homedir()) {
  const root = path.join(home, '.gemini');
  return catalogue(root, async () => {
    const plugins = await directories(path.join(root, 'config', 'plugins'));
    return withSkills(antigravity, [path.join(root, 'config', 'skills'),
      ...plugins.map(dir => path.join(dir, 'skills')), path.join(root, 'antigravity', 'builtin', 'skills')]);
  }, antigravity);
}

export function claudeCommands(wslDistro = 'Decodo-WSL', wslUser = process.env.DESKDUO_CLAUDE_WSL_USER, home?: string) {
  if (!home && (process.platform !== 'win32' || !/^[\w-][\w.-]*$/.test(wslDistro) ||
      !wslUser || !/^[\w-][\w.-]*$/.test(wslUser))) return Promise.resolve(claude);
  const root = path.join(home ?? path.join('\\\\wsl.localhost', wslDistro, 'home', wslUser!), '.claude');
  return catalogue(root, async () => {
    const custom: Record<string, string> = Object.create(null);
    for (const file of await entries(path.join(root, 'commands'))) {
      if (!file.isFile() || !/\.md$/i.test(file.name)) continue;
      const name = file.name.slice(0, -3);
      if (validName.test(name) && !claude.some(item => item.label === name)) custom[name] = 'Claude 自定义指令';
    }
    return withSkills([...claude, ...commands(custom)], [path.join(root, 'skills')]);
  }, claude);
}
