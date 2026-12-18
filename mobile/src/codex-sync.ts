import type { ClientMessage, ServerMessage } from '../../gateway/src/shared/protocol';

type Resume = Extract<ClientMessage, { type: 'sync.resume' }>;

/** A cursor belongs to the last watched thread and only advances on received gateway frames. */
export class CodexSync {
  private cursor?: { threadId: string | null; epoch: string; sequence: number };
  private pending?: Resume;
  private watching = false;

  isLive(threadId: string | null): boolean {
    return this.watching && !this.pending && this.cursor?.threadId === threadId;
  }

  begin(threadId: string | null): Resume | undefined {
    if (this.pending || (this.watching && this.cursor?.threadId === threadId)) return;
    if (this.cursor?.threadId !== threadId) this.cursor = undefined;
    return this.pending = {
      type: 'sync.resume', epoch: this.cursor?.epoch ?? null, after: this.cursor?.sequence ?? 0, threadId,
    };
  }

  received(message: ServerMessage): boolean {
    if (message.type === 'sync.ready') {
      if (!this.pending) return false;
      this.cursor = { threadId: this.pending.threadId, epoch: message.epoch, sequence: message.sequence };
      this.pending = undefined;
      this.watching = true;
      return true;
    }
    if (this.watching && !this.pending && this.cursor && message.epoch && Number.isSafeInteger(message.sequence)) {
      if (message.epoch !== this.cursor.epoch) {
        if (message.type === 'bridge.status') this.cursor = { ...this.cursor, epoch: message.epoch, sequence: message.sequence! };
      } else this.cursor.sequence = Math.max(this.cursor.sequence, message.sequence!);
    }
    return false;
  }

  notSent(resume: Resume) {
    if (this.pending === resume) this.pending = undefined;
  }

  reset() { this.cursor = undefined; this.disconnected(); }

  disconnected() {
    this.pending = undefined;
    this.watching = false;
  }
}
