import { describe, expect, it } from 'vitest';
import {
  buildReferencedConversationsPrompt,
  flattenReferableConversations,
} from '../src/conversation-refs-prompt';
import type { ThreadSummaryModel } from '../src/ui/types';

function makeThread(partial: Partial<ThreadSummaryModel> & { id: string; agent: ThreadSummaryModel['agent'] }): ThreadSummaryModel {
  return {
    ref: { gateway: 'https://demo.local', provider: partial.agent, conversationId: partial.id },
    title: partial.title ?? partial.id,
    updatedAt: partial.updatedAt ?? 0,
    state: partial.state ?? 'idle',
    ...partial,
  };
}

describe('flattenReferableConversations', () => {
  it('sorts most recently completed conversations first, includes side chats, and excludes current conversation', () => {
    const threads: ThreadSummaryModel[] = [
      makeThread({ id: 'running-newest', agent: 'antigravity', title: '正在跑的', updatedAt: 5000, state: 'running' }),
      makeThread({ id: 'done-older', agent: 'codex', title: '较早完成的', updatedAt: 2000, state: 'idle' }),
      makeThread({
        id: 'done-newest',
        agent: 'antigravity',
        title: '刚完成的',
        updatedAt: 4000,
        state: 'idle',
        project: 'lab',
        sideConversations: [
          { id: 'side-newest', title: '刚完成的侧边', status: 'idle', updatedAt: new Date(4500).toISOString() },
          { id: 'current-chat', title: '当前自己', status: 'idle', updatedAt: new Date(4900).toISOString() },
        ],
      }),
      makeThread({ id: 'done-mid', agent: 'claude', title: '中间完成的', updatedAt: 3000, state: 'idle' }),
    ];

    const list = flattenReferableConversations(threads, 'current-chat');
    expect(list.map(x => x.id)).toEqual([
      'side-newest',
      'done-newest',
      'done-mid',
      'done-older',
      'running-newest',
    ]);
    expect(list[0]).toMatchObject({ isSide: true, parentId: 'done-newest', parentTitle: '刚完成的' });
  });
});

describe('buildReferencedConversationsPrompt', () => {
  it('returns plain user text when neither readAll nor selected conversations are set', () => {
    expect(buildReferencedConversationsPrompt({ userText: '普通问题', selected: [], readAll: false })).toBe('普通问题');
  });

  it('builds a cross-session-synthesis skill prompt with exact anchors for selected conversations', () => {
    const selected = flattenReferableConversations([
      makeThread({ id: '11111111-1111-4111-8111-111111111111', agent: 'antigravity', title: 'EXP-32 实验', updatedAt: 4000, state: 'idle', project: 'universal' }),
      makeThread({ id: 'codex-thread-2', agent: 'codex', title: '语音修复', updatedAt: 3000, state: 'idle', cwd: 'D:\\work\\repo' }),
    ]);
    const prompt = buildReferencedConversationsPrompt({
      userText: '对比这两个对话的结论并给下一步计划',
      selected,
      readAll: false,
    });
    expect(prompt).toContain('cross-session-synthesis');
    expect(prompt).toContain('conversation://11111111-1111-4111-8111-111111111111');
    expect(prompt).toContain('transcript_full.jsonl');
    expect(prompt).toContain('threadId=codex-thread-2');
    expect(prompt).toContain('对比这两个对话的结论并给下一步计划');
  });

  it('supports read-all mode with default task when user leaves textarea blank', () => {
    const prompt = buildReferencedConversationsPrompt({
      userText: '',
      selected: [],
      readAll: true,
    });
    expect(prompt).toContain('cross-session-synthesis');
    expect(prompt).toContain('读取范围：全部近期对话');
    expect(prompt).toContain('【后续任务】');
  });

  it('never truncates the user prompt even when many referenced conversations exceed maxChars', () => {
    const many = flattenReferableConversations(Array.from({ length: 30 }, (_, i) =>
      makeThread({
        id: `00000000-0000-4000-8000-${String(i).padStart(12, '0')}`,
        agent: 'antigravity',
        title: `很长的科研实验对话标题编号-${i}-用于测试长度溢出`,
        updatedAt: 5000 - i,
        state: 'idle',
        project: 'universal',
      }),
    ));
    const userInstruction = '这是最核心的用户指令，无论引用多少个对话都绝对不能被截断_UNIQUE_TAIL_MARKER';
    const prompt = buildReferencedConversationsPrompt({
      userText: userInstruction,
      selected: many,
      readAll: false,
      maxChars: 600,
    });
    expect(prompt).toContain(userInstruction);
    expect(prompt).toContain('省略');
    expect(prompt.length).toBeLessThanOrEqual(600);
  });
});
