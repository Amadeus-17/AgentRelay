import type { AgentId, ThreadState, ThreadSummaryModel } from './ui/types';

export interface ReferableConversation {
  key: string;
  id: string;
  agent: AgentId;
  title: string;
  project?: string;
  cwd?: string;
  updatedAt: number;
  state: ThreadState;
  isSide?: boolean;
  parentId?: string;
  parentTitle?: string;
}

const AGENT_LABELS: Record<AgentId, string> = {
  antigravity: 'Antigravity',
  codex: 'Codex',
  claude: 'Claude Code',
  chatgpt: 'ChatGPT',
};

function isCompletedState(state: ThreadState): boolean {
  return state === 'idle';
}

/**
 * Flattens main conversations and Antigravity side conversations, excludes the
 * currently open conversation, and sorts most recently completed conversations
 * first (completed `idle` descending by updatedAt, followed by active/other
 * conversations descending by updatedAt).
 */
export function flattenReferableConversations(
  threads: readonly ThreadSummaryModel[],
  currentConversationId?: string,
): ReferableConversation[] {
  const current = currentConversationId?.toLowerCase();
  const byKey = new Map<string, ReferableConversation>();

  for (const row of threads) {
    if (!row.id) continue;
    const rowIdLower = row.id.toLowerCase();
    if (rowIdLower !== current) {
      const key = `${row.agent}:${row.id}`;
      byKey.set(key, {
        key,
        id: row.id,
        agent: row.agent,
        title: row.title || `${AGENT_LABELS[row.agent]} 对话`,
        ...(row.project ? { project: row.project } : {}),
        ...(row.cwd ? { cwd: row.cwd } : {}),
        updatedAt: Number.isFinite(row.updatedAt) ? row.updatedAt : 0,
        state: row.state,
      });
    }
    if (row.agent === 'antigravity' && row.sideConversations?.length) {
      for (const side of row.sideConversations) {
        if (!side.id || side.id.toLowerCase() === current) continue;
        const key = `antigravity:${side.id}`;
        if (byKey.has(key)) continue;
        byKey.set(key, {
          key,
          id: side.id,
          agent: 'antigravity',
          title: side.title || '侧边对话',
          ...(row.project ? { project: row.project } : {}),
          updatedAt: Date.parse(side.updatedAt) || 0,
          state: side.status,
          isSide: true,
          parentId: row.id,
          parentTitle: row.title,
        });
      }
    }
  }

  return [...byKey.values()].sort((a, b) => {
    const aDone = isCompletedState(a.state) ? 0 : 1;
    const bDone = isCompletedState(b.state) ? 0 : 1;
    if (aDone !== bDone) return aDone - bDone;
    if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt;
    return a.id.localeCompare(b.id);
  });
}

function formatUtcMinute(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '时间未知';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function anchorForConversation(item: ReferableConversation): string {
  const label = AGENT_LABELS[item.agent];
  const title = item.title.replace(/[\r\n]+/g, ' ').trim().slice(0, 80);
  const metaParts = [
    item.project ? `项目:${item.project}` : '',
    item.isSide && item.parentId ? `侧边对话(父:${item.parentId.slice(0, 8)})` : '',
    `更新:${formatUtcMinute(item.updatedAt)}`,
  ].filter(Boolean);

  if (item.agent === 'antigravity') {
    return `- [${label}] [${title}](conversation://${item.id}) | id=${item.id} | ${metaParts.join(' · ')} | 优先无截断读 transcript_full.jsonl（回退 transcript.jsonl）`;
  }
  if (item.agent === 'codex') {
    const cwdHint = item.cwd ? ` | cwd=${item.cwd}` : '';
    return `- [${label}] ${title} | threadId=${item.id}${cwdHint} | ${metaParts.join(' · ')} | 按 rollout-*.jsonl + file_rel 无截断读取`;
  }
  if (item.agent === 'claude') {
    return `- [${label}] ${title} | sessionId=${item.id} | ${metaParts.join(' · ')} | 按项目 _compact_keep/ 或会话日志无截断读取`;
  }
  return `- [${label}] ${title} | id=${item.id} | ${metaParts.join(' · ')}`;
}

export function buildReferencedConversationsPrompt(options: {
  userText: string;
  selected: readonly ReferableConversation[];
  readAll: boolean;
  maxChars?: number;
}): string {
  const task = options.userText.trim();
  const { selected, readAll } = options;
  if (!readAll && selected.length === 0) return task;

  const lines: string[] = [
    '请先调用并严格遵循 `cross-session-synthesis` 技能（跨会话无截断读取、去重消歧与来源追溯规范），再完成下方任务。',
  ];

  if (readAll) {
    lines.push('【读取范围：全部近期对话】');
    lines.push('请按 `cross-session-synthesis` 的全源盘点规则，无截断读取全部相关平台（Antigravity `transcript_full.jsonl`、Codex `rollout-*.jsonl`、Claude `_compact_keep/` 等）的近期对话记录，不要遗漏来源。');
  } else {
    lines.push(`【指定读取以下 ${selected.length} 个对话（优先读完整无截断日志）】`);
    for (const item of selected) {
      lines.push(anchorForConversation(item));
    }
  }

  lines.push('');
  lines.push('【后续任务】');
  lines.push(task || '请基于上述对话的完整原文内容进行跨会话汇总，列出已证实结论与来源、当前进展及下一步行动建议。');

  const combined = lines.join('\n');
  const maxChars = options.maxChars ?? 3800;
  if (combined.length <= maxChars || readAll) return combined;

  // Compact fallback when many conversations are selected: ALWAYS preserve the full user prompt
  // first, and allocate the remaining character budget to referenced conversations.
  const header = '请先调用并严格遵循 `cross-session-synthesis` 技能无截断读取以下指定对话，再完成后续任务：';
  const tail = `\n\n【后续任务】\n${task || '请基于上述对话完整原文进行汇总并给出下一步建议。'}`;
  const reservedNotice = '\n…（其余 999 个已选对话因长度上限省略）';
  const budget = maxChars - header.length - tail.length;
  if (budget <= 0) {
    // Even if user's own prompt alone exceeds maxChars, never truncate the user's instruction.
    const minimalRef = selected[0]
      ? `（已附 ${selected.length} 个引用对话，首个 id=${selected[0].id}）\n\n`
      : '';
    return `${minimalRef}${task}`;
  }
  const refLines: string[] = [];
  let used = 0;
  let omitted = 0;
  for (let i = 0; i < selected.length; i++) {
    const item = selected[i]!;
    const line = `- [${AGENT_LABELS[item.agent]}] ${item.title.slice(0, 48)} | id=${item.id}${item.project ? ` (${item.project})` : ''}`;
    const remaining = selected.length - i - 1;
    const reserve = remaining > 0 ? reservedNotice.length : 0;
    if (used + 1 + line.length + reserve > budget) {
      omitted = selected.length - i;
      break;
    }
    refLines.push(line);
    used += 1 + line.length;
  }
  if (omitted > 0) {
    refLines.push(`…（其余 ${omitted} 个已选对话因长度上限省略）`);
  }
  return `${header}\n${refLines.join('\n')}${tail}`;
}
