import type { CodexActivity } from './codex-timeline';

function short(value: string): string {
  const line = value.trim().split(/\r?\n/).find(Boolean)?.trim() ?? '';
  return line.length > 140 ? line.slice(0, 139) + '…' : line;
}

function commandLine(command: string): string {
  // Strip only a recognized outer shell. Keep the original intact in expanded details.
  const wrapped = command.trim().replace(/^(?:"[^"]*[\\/](?:pwsh|powershell)(?:\.exe)?"|(?:\S*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-[\w-]+\s+)*?-(?:c|command)\s+/i, '')
    .replace(/^(?:"[^"]*[\\/](?:ba|z)?sh"|(?:\S*[\\/])?(?:ba|z)?sh)\s+-[a-z]*c\s+/i, '');
  const unquoted = wrapped.match(/^(['"])([\s\S]*)\1$/);
  return short(unquoted ? unquoted[2] : wrapped);
}

export function activitySummary(a?: CodexActivity): string | undefined {
  if (!a) return;
  if (a.type === 'commandExecution') {
    for (const entry of a.commandActions ?? []) {
      if (!entry || typeof entry !== 'object') continue;
      const action = entry as Record<string, unknown>;
      const path = typeof action.path === 'string' ? action.path : '';
      const name = typeof action.name === 'string' ? action.name : path;
      if (action.type === 'read' && name) return '读取 ' + short(name);
      if (action.type === 'search' && typeof action.query === 'string' && action.query) return '搜索 ' + short(action.query);
      if (action.type === 'listFiles' && path) return '列出 ' + short(path);
    }
    if (a.command) return commandLine(a.command);
  }
  if (a.type === 'fileChange' && a.changes?.length) return '修改 ' + short(a.changes[0].path);
  if (a.tool) return short([a.server, a.tool].filter(Boolean).join(' · '));
  if (a.query) return '搜索 ' + short(a.query);
}
