import type { CodexMessage } from './codex-timeline';
import type { ChatMessageModel, SendMode } from './ui/types';

type Phase = NonNullable<ChatMessageModel['delivery']>;
type Submission = {
  id: string;
  mode: SendMode;
  text: string;
  images: number;
  turn?: string | null;
};
type Echo = Submission & {
  phase: Phase;
  dispatched: boolean;
  // null means the thread was empty, undefined means history wasn't loaded yet.
  after?: string | null;
  startedTurn?: string;
};

const normalized = (text: string) => text.trim().replace(/\r\n/g, '\n');

/** One per paired Codex draft. Projection only: no transport, retry, or history writes. */
export class CodexEchoes {
  private rows: Echo[] = [];
  private listeners = new Set<() => void>();
  private consumed = new Set<string>();
  private tail?: string | null;

  get = () => this.rows;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private set(rows: Echo[]) {
    this.rows = rows.slice(-64);
    if (!this.rows.length) this.consumed.clear();
    this.listeners.forEach(listener => listener());
  }

  // Outbox items already have their own bubble. Hand it over only on a positive receipt.
  begin(input: Submission, fromOutbox = false) {
    const row: Echo = { ...input, phase: 'sending', dispatched: fromOutbox, after: this.tail };
    if (!fromOutbox) {
      this.set([...this.rows.filter(r => r.phase !== 'failed'), row]);
    }
    const replace = (patch: Partial<Echo>) => {
      if (!this.rows.some(r => r.id === input.id)) return; // live echo preceded the RPC result
      this.set(this.rows.map(r => r.id === input.id ? { ...r, ...patch } : r));
    };
    return {
      dispatched: () => replace({ dispatched: true, after: this.tail }),
      confirmed: (startedTurn?: string) => {
        const phase = input.mode === 'queue' ? 'queued' : 'accepted';
        if (!fromOutbox) replace({ phase, startedTurn });
        else if (!this.rows.some(r => r.id === input.id)) this.set([...this.rows, { ...row, phase, startedTurn }]);
      },
      failed: (uncertain: boolean) => replace({ phase: uncertain ? 'uncertain' : 'failed' }),
    };
  }

  clearProblem() {
    const rows = this.rows.filter(r => r.phase !== 'failed' && r.phase !== 'uncertain');
    if (rows.length !== this.rows.length) this.set(rows);
  }

  reset() {
    this.tail = undefined;
    if (this.rows.length) this.set([]);
  }

  reconcile(messages: readonly CodexMessage[]) {
    this.tail = messages.at(-1)?.key ?? null;
    if (!this.rows.length) return;
    const matched = new Set<string>();
    const indexes = new Map<string, number>();
    const firstByTurn = new Map<string, number>();
    const users: CodexMessage[] = [];
    messages.forEach((m, i) => {
      indexes.set(m.key, i);
      if (!firstByTurn.has(m.turnId)) firstByTurn.set(m.turnId, i);
      if (m.kind === 'user' && !this.consumed.has(m.key)) users.push(m);
    });
    const claim = (r: Echo, m: CodexMessage) => {
      matched.add(r.id);
      this.consumed.add(m.key);
    };
    // Reserve exact matches first, even when identical submissions came back out of order.
    for (const user of users) {
      const row = this.rows.find(r => !matched.has(r.id) && (r.id === user.itemId || r.id === user.clientUserMessageId));
      if (row) claim(row, user);
    }
    // Desktop can assign a fresh id when dequeuing. An older page must never consume a
    // new submission. Only consider records beyond the boundary captured at dispatch.
    for (const row of this.rows) {
      if (!row.dispatched || row.phase === 'failed' || matched.has(row.id)) continue;
      const boundary = row.after === null ? -1 : row.after ? indexes.get(row.after) : undefined;
      if (boundary === undefined && !row.startedTurn && !row.turn) continue;
      const expectedText = normalized(row.text);
      const user = users.find(m => {
        if (this.consumed.has(m.key) || m.clientUserMessageId) return false;
        if (row.startedTurn && row.startedTurn !== m.turnId) return false;
        if (row.mode === 'steer' ? row.turn !== m.turnId : row.turn === m.turnId) return false;
        if (boundary !== undefined) {
          if (indexes.get(m.key)! <= boundary) return false;
        } else if (!row.startedTurn) {
          // A restored outbox may have sent while this conversation was closed.
          // Only a turn following the known active turn can consume a queued row.
          const prior = row.turn ? firstByTurn.get(row.turn) : undefined;
          if (row.mode !== 'queue' || prior === undefined || prior >= indexes.get(m.key)!) return false;
        }
        return normalized(m.text) === expectedText && (m.images?.length ?? 0) === row.images;
      });
      if (user) claim(row, user);
    }
    if (matched.size) this.set(this.rows.filter(r => !matched.has(r.id)));
  }
}

export function echoBubbles(rows: readonly Echo[]): ChatMessageModel[] {
  return rows.map(row => ({
    key: 'codex-local/' + row.id, kind: 'user',
    text: [row.text, row.images ? '图片 × ' + row.images : ''].filter(Boolean).join('\n'),
    delivery: row.phase,
  }));
}
