import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { resolveClaudeCommand, type ClaudeConfig } from './state.js';

it.skipIf(process.platform === 'win32')('does not launch a disguised Windows interop binary in a Linux Claude runtime', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-native-cli-'));
  const executable = path.join(root, 'claude');
  const config: ClaudeConfig = { enabled: true, executable, claudeHome: root, projects: [], defaultPermissionMode: 'default' };
  try {
    await fs.writeFile(executable, 'MZsynthetic Windows binary', { mode: 0o700 });
    expect(await resolveClaudeCommand(config)).toBeUndefined();
    await fs.writeFile(executable, '#!/bin/sh\nexit 0\n');
    expect(await resolveClaudeCommand(config)).toEqual({ command: executable, args: [] });
  } finally { await fs.rm(root, { recursive: true, force: true }); }
});
