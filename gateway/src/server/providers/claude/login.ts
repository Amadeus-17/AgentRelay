import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { checkClaudeNetwork, claudeProxyEnvironment, normalizeClaudeProxy } from './launch-safety.js';
import { record, resolveClaudeCommand, type ClaudeConfig } from './state.js';
import { parseWslConfiguration } from './wsl-config.js';
import { bundledWslNodePath, captureWslPath, wslExecutable, wslPrefix } from './wsl-client.js';

function run(command: string, args: string[], options: { env?: NodeJS.ProcessEnv; cwd?: string } = {}): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { ...options, stdio: 'inherit', shell: false });
    child.once('error', () => reject(new Error('Claude CLI 登录未启动。')));
    child.once('exit', code => resolve(code ?? 1));
  });
}

async function main() {
  const input = record(JSON.parse(process.argv[2] ?? '{}'));
  if (input.runtime === 'wsl' && process.platform === 'win32') {
    const config = parseWslConfiguration(input);
    const script = await captureWslPath(config, fileURLToPath(import.meta.url));
    let node = config.wsl.nodeExecutable;
    if (!node && await fs.stat(bundledWslNodePath).then(info => info.isFile(), () => false)) {
      node = await captureWslPath(config, bundledWslNodePath);
    }
    return run(wslExecutable(), [...wslPrefix(config), node ?? '/usr/bin/node', script, JSON.stringify(config)]);
  }
  if (input.runtime !== 'wsl' && input.runtime !== 'native' ||
      input.runtime === 'wsl' && process.platform !== 'linux' ||
      input.runtime === 'native' && process.platform !== 'win32') throw new Error('Claude CLI 登录环境无效。');
  const home = os.userInfo().homedir;
  const proxy = normalizeClaudeProxy(input.proxy);
  const config: ClaudeConfig = { enabled: true, projects: [], defaultPermissionMode: 'default',
    claudeHome: input.runtime === 'native' && typeof input.claudeHome === 'string' && path.isAbsolute(input.claudeHome)
      ? input.claudeHome : path.join(home, '.claude'),
    ...(input.runtime === 'wsl' ? { wslHome: home } : {}),
    ...(typeof input.executable === 'string' && input.executable ? { executable: input.executable } : {}), ...(proxy ? { proxy } : {}) };
  const command = await resolveClaudeCommand(config);
  if (!command) throw new Error('未找到 Claude CLI。');
  const env = await checkClaudeNetwork(config, command.command);
  const args = [...command.args];
  if (!config.wslHome) {
    env.CLAUDE_CONFIG_DIR = config.claudeHome;
    args.push('--settings', JSON.stringify({ env: claudeProxyEnvironment(proxy!) }));
  }
  return run(command.command, [...args, 'auth', 'login'], { cwd: input.runtime === 'wsl' ? home : process.cwd(), env });
}

async function showResult() {
  try { process.exitCode = await main(); }
  catch (error) {
    console.error(error instanceof Error ? error.message : 'Claude CLI 登录未启动。');
    process.exitCode = 1;
  }
  if (process.exitCode && process.argv[3] === '--keep-open' && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr });
    try { await terminal.question('按 Enter 关闭此窗口。'); }
    finally { terminal.close(); }
  }
}

void showResult();
