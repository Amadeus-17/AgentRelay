#!/usr/bin/env node
// Local diagnostics only. This module has no create/send/resume call and never
// opens a model conversation. Model messages travel through the provider API.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './configure.mjs';

async function defaultManager(dataDirectory) {
  let module;
  try { module = await import('../../gateway/dist-server/server/providers/claude/runtime.js'); }
  catch { throw Error('缺少已编译的 WSL 组件；请安装当前完整版本，或先在 gateway 执行 npm run build。'); }
  return new module.ClaudeRuntimeManager(dataDirectory, { poll: false });
}

export async function checkEnvironment(dataDirectory, createManager = defaultManager) {
  const loaded = loadConfig(dataDirectory);
  if (loaded.value.runtime !== 'wsl' || loaded.value.enabled !== true)
    throw Error('请先保存并启用 WSL 配置；检查不会更改运行环境或发送消息。');
  const manager = await createManager(dataDirectory);
  let timer;
  try {
    const status = await Promise.race([
      manager.status(),
      new Promise((_, reject) => { timer = setTimeout(() => reject(Error('WSL 环境检查超时，请检查发行版、Linux 用户和 Node 路径。')), 35000); }),
    ]);
    return { provider: 'claude', checked: true, modelCalled: false, ...status };
  } finally {
    clearTimeout(timer);
    await manager.close();
  }
}

export async function main(args) {
  if (args.length !== 2 || args[0] !== '--data-dir' || !args[1])
    throw Error('用法：node tools/claude/check-wsl.mjs --data-dir <Windows 网关绝对数据目录>');
  const status = await checkEnvironment(args[1]);
  console.log(JSON.stringify(status, null, 2));
  console.log('环境检查与 Claude 消息通道分离。本次没有发送提示词、运行任务或验证账号配额。');
  if (status.status !== 'ready') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
}
