import { useEffect, useState } from 'react';
import type { CodexChannel } from './codex-channel';
import type { AgentCommand } from './ui/types';

const builtins: AgentCommand[] = [
  { command: '/compact', label: 'compact', description: '压缩上下文（调用 Codex 原生压缩）', kind: 'command' },
  { command: '/review', label: 'review', description: '开始代码审查', kind: 'command' },
];

type SkillList = { data?: { skills?: unknown[] }[]; skills?: unknown[] };
function commands(result: SkillList) {
  const items = [...builtins], seen = new Set<string>();
  const groups = Array.isArray(result?.data) ? result.data : [result];
  for (const group of groups) {
    if (!Array.isArray(group?.skills)) continue;
    for (const skill of group.skills) {
      const { name, shortDescription, description, enabled } = (skill ?? {}) as Record<string, unknown>;
      if (typeof name !== 'string' || !name || /\s/.test(name) || enabled === false || seen.has(name)) continue;
      seen.add(name);
      const detail = [shortDescription, description].find((s): s is string => typeof s === 'string' && !!s.trim());
      items.push({ command: '$' + name, label: name, kind: 'skill', description: detail?.trim() || 'Codex Skill' });
    }
  }
  return items;
}

export function useCodexCommands(channel: CodexChannel, connected: boolean, cwd?: string) {
  const [catalog, setCatalog] = useState<{ channel: CodexChannel; cwd?: string; items: AgentCommand[] }>();
  useEffect(() => {
    setCatalog(undefined);
    if (!connected) return;
    let live = true;
    void channel.rpc<SkillList>('skills/list', cwd ? { cwds: [cwd] } : {}).then(result => {
      if (live) setCatalog({ channel, cwd, items: commands(result) });
    }).catch(() => { /* Older desktops may not support skills. */ });
    return () => { live = false; };
  }, [channel, connected, cwd]);
  return connected && catalog?.channel === channel && catalog.cwd === cwd ? catalog.items : builtins;
}

export function isCompactCommand(text: string, mode: string, imageCount: number) {
  return mode === 'idle' && !imageCount && text.trim() === '/compact';
}
