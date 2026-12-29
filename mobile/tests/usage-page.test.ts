import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { UsagePage, type LocalUsageView } from '../src/ui/UsagePage';

vi.mock('../src/local-usage', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/local-usage')>();
  return {
    ...actual,
    useUsageDay: () => ({
      data: {
        buckets: [],
        conversations: [
          {
            conversationId: 'ag-day-1',
            tool: 'antigravity',
            title: 'AG Daily Conversation',
            project: { id: 'p-ag', name: 'ag-proj' },
            updatedAt: Date.now(),
            grossInput: 2000,
            cachedInput: 1000,
            newInput: 1000,
            output: 500,
            calls: 2,
            turns: 1,
          },
        ],
      },
      failed: false,
    }),
  };
});

describe('UsagePage conversation token breakdown', () => {
  it('renders conversation token rankings with agent filter pills and scope toggle', () => {
    const usage: LocalUsageView = {
      summary: {
        status: 'ready',
        updatedAt: Date.now(),
        totals: { grossInput: 15000, cachedInput: 9000, newInput: 6000, output: 3000, calls: 10, turns: 5 },
        tools: {
          codex: { grossInput: 10000, cachedInput: 6000, newInput: 4000, output: 2000, calls: 6, turns: 3 },
          antigravity: { grossInput: 5000, cachedInput: 3000, newInput: 2000, output: 1000, calls: 4, turns: 2 },
        },
        hours: [],
        conversations: [
          {
            conversationId: 'codex-1',
            tool: 'codex',
            title: 'Codex Heavy Task',
            project: { id: 'p-c', name: 'codex-proj' },
            updatedAt: Date.now(),
            grossInput: 10000,
            cachedInput: 6000,
            newInput: 4000,
            output: 2000,
            calls: 6,
            turns: 3,
          },
          {
            conversationId: 'ag-1',
            tool: 'antigravity',
            project: { id: 'p-a', name: 'ag-proj' },
            updatedAt: Date.now(),
            grossInput: 5000,
            cachedInput: 3000,
            newInput: 2000,
            output: 1000,
            calls: 4,
            turns: 2,
          },
        ],
      },
      days: new Map(),
      error: false,
      refresh: vi.fn(),
    };

    const html = renderToStaticMarkup(createElement(UsagePage, {
      origin: 'https://relay.example',
      usage,
      threads: [{
        id: 'ag-1',
        agent: 'antigravity',
        ref: { gateway: 'https://relay.example', provider: 'antigravity', conversationId: 'ag-1' },
        title: 'Antigravity Deep Research',
        updatedAt: Date.now(),
        state: 'idle',
      }],
      onOpenConversation: vi.fn(),
      onBack: vi.fn(),
    }));

    expect(html).toContain('对话用量排行');
    expect(html).toContain('全部 (2)');
    expect(html).toContain('Codex (1)');
    expect(html).toContain('Antigravity (1)');
    expect(html).toContain('Codex Heavy Task');
    expect(html).toContain('Antigravity Deep Research');
    expect(html).toContain('12K');
    expect(html).toContain('6K');
  });
});
