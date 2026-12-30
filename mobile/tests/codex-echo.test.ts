import { describe, expect, it } from 'vitest';
import { CodexEchoes, echoBubbles } from '../src/codex-echo';

describe('CodexEchoes', () => {
  it('tracks delivery phases and reconciles by clientUserMessageId first', () => {
    const echoes = new CodexEchoes();
    echoes.reconcile([]);
    const op = echoes.begin({ id: 'msg-1', mode: 'idle', text: 'hello', images: 0, turn: null });
    expect(echoBubbles(echoes.get())).toEqual([
      { key: 'codex-local/msg-1', kind: 'user', text: 'hello', delivery: 'sending' },
    ]);
    op.dispatched();
    op.confirmed('turn-1');
    expect(echoBubbles(echoes.get())[0]?.delivery).toBe('accepted');

    echoes.reconcile([
      { key: 'turn-1/item-1', itemId: 'item-1', turnId: 'turn-1', kind: 'user', label: '你', text: 'hello', clientUserMessageId: 'msg-1' },
    ]);
    expect(echoes.get()).toEqual([]);
  });

  it('marks failed/uncertain states and clears them on acknowledge', () => {
    const echoes = new CodexEchoes();
    const op = echoes.begin({ id: 'msg-2', mode: 'idle', text: 'retry me', images: 0, turn: null });
    op.failed(true);
    expect(echoBubbles(echoes.get())[0]?.delivery).toBe('uncertain');
    echoes.clearProblem();
    expect(echoes.get()).toEqual([]);
  });
});
