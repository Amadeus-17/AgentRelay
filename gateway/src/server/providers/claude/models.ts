import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { CLAUDE_FOLLOW, claudeEffortLevels, type ClaudeModel, type ClaudeModels } from '../../../shared/claude.js';
import { ClaudeProcess } from './process.js';
import { isClaudeModelId, record, resolveClaudeCommand, type ClaudeConfig } from './state.js';

const modelId = (value: unknown) => isClaudeModelId(value)
  && value !== 'default' && value !== CLAUDE_FOLLOW ? value : undefined;
const levels = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

export function unavailableModels(): ClaudeModels {
  return { provider: 'claude', data: [{ id: CLAUDE_FOLLOW, label: '跟随桌面' }], source: 'fallback', effortSupported: false };
}

// Project only the CLI's model metadata. Initialize also contains private
// account, path, plugin and tool fields which must never reach the phone.
export function projectClaudeModels(probe: Awaited<ReturnType<ClaudeProcess['readCatalogue']>>): ClaudeModels {
  const init = record(probe.init);
  if (!Array.isArray(init.models) || !init.models.length) return unavailableModels();
  const data = new Map<string, ClaudeModel>();
  let recommended: string | undefined;
  let defaultEfforts: ClaudeModel['efforts'];
  for (const input of init.models) {
    const row = record(input);
    const resolved = modelId(row.resolvedModel);
    const advertised = row.supportedEffortLevels;
    const efforts = row.supportsEffort === false ? [] : Array.isArray(advertised)
      ? levels.filter(level => advertised.includes(level)) : undefined;
    if (row.value === 'default') {
      recommended = resolved;
      defaultEfforts = efforts;
      continue;
    }
    const value = modelId(row.value);
    if (!value) continue;
    // Pin a family alias to the exact version offered now. Provider-specific
    // selectors remain intact if they point to a different deployment.
    const id = /^(opus|sonnet|haiku|fable)$/.test(value) && resolved?.startsWith('claude-' + value + '-') ? resolved : value;
    if (data.has(id)) continue;
    const label = typeof row.displayName === 'string' && row.displayName.trim().length > 0 &&
      row.displayName.length <= 160 && !/[\x00-\x1f\x7f]/.test(row.displayName) ? row.displayName.trim() : id;
    data.set(id, { id, label, ...(resolved ? { resolvedModel: resolved } : {}),
      ...(efforts ? { efforts } : {}) });
  }
  if (!data.size && !recommended) return unavailableModels();
  const actual = modelId(probe.model) ?? recommended;
  const selected = [...data.values()].find(item => item.id === actual || item.resolvedModel === actual);
  const applied = levels.find(value => value === probe.effort);
  const follow: ClaudeModel = { id: CLAUDE_FOLLOW, label: '跟随桌面',
    ...(actual ? { resolvedModel: actual } : {}),
    efforts: selected?.efforts ?? (actual === recommended ? defaultEfforts : undefined) ?? claudeEffortLevels(actual ?? ''),
    ...(applied ? { defaultEffort: applied } : {}) };
  const version = init.claude_code_version;
  return { provider: 'claude', source: 'cli', data: [follow, ...data.values()], effortSupported: true,
    ...(typeof version === 'string' && /^\d{1,5}\.\d{1,5}\.\d{1,5}$/.test(version) ? { cliVersion: version } : {}) };
}

async function readMenu(config: ClaudeConfig, signal: AbortSignal): Promise<ClaudeModels> {
  const command = await resolveClaudeCommand(config);
  if (!command || signal.aborted) return unavailableModels();
  const cwd = await fs.mkdtemp(path.join(os.tmpdir(), 'agentrelay-claude-models-'));
  const child = new ClaudeProcess({ ...command, cwd, sessionId: randomUUID(), resume: false, permissionMode: 'default',
    catalogueOnly: true, claudeHome: config.claudeHome, network: config, initializeTimeoutMs: 8_000,
    onMessage() {}, onExit() {} });
  const cancel = () => { void child.close().catch(() => {}); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    if (signal.aborted) return unavailableModels();
    return projectClaudeModels(await child.readCatalogue());
  } finally {
    signal.removeEventListener('abort', cancel);
    await child.close().catch(() => {});
    await fs.rmdir(cwd).catch(() => {});
  }
}

export class ClaudeModelCatalogue {
  private cache: { key: string; until: number; result: Promise<ClaudeModels>; abort: AbortController } | undefined;
  constructor(private readonly probe = readMenu) {}

  async list(config: ClaudeConfig): Promise<ClaudeModels> {
    if (!config.enabled) { this.close(); return unavailableModels(); }
    const stamp = await fs.stat(path.join(config.claudeHome, 'settings.json')).then(s => s.mtimeMs, () => 0);
    const key = JSON.stringify([config.wslHome, config.claudeHome, config.executable, config.proxy, stamp]);
    if (this.cache?.key === key && this.cache.until > Date.now()) return this.cache.result;
    this.close();
    const abort = new AbortController();
    const result = this.probe(config, abort.signal).catch(() => unavailableModels());
    const cache = { key, abort, result, until: Infinity };
    this.cache = cache;
    void result.then(menu => { cache.until = Date.now() + (menu.source === 'cli' ? 120_000 : 12_000); });
    return result;
  }

  close() {
    this.cache?.abort.abort();
    this.cache = undefined;
  }
}
