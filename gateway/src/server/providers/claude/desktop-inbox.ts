import { randomUUID } from 'node:crypto';
import { promptText, uuid } from './state.js';

/** Private outbound evidence. Never populate from a history request or from the transcript itself. */
export interface DesktopText {
  readonly sessionId: string;
  readonly messageId: string;
  readonly sender: 'AgentRelay' | 'AgentRelay-Test';
  readonly text: string;
  readonly caption?: string;
}

/** Pure framing only. This does not open a socket, authorize a send or launch a CLI. */
export function desktopTextFrame(sent: DesktopText) {
  if (!uuid.test(sent.sessionId) || !uuid.test(sent.messageId)) throw new Error('Invalid Desktop message identity');
  return {
    type: 'user', msgV: 1, priority: 'next', session_id: sent.sessionId, uuid: randomUUID(),
    msg_id: sent.messageId, from: sent.sender, message: { role: 'user', content: promptText(sent.text) },
  };
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Desktop stores a human follow-up delivered between tools as a system-rendered
 * attachment. Only the prompt itself is user text. Never display its wrapper,
 * a task notification or a foreign peer as a locally typed message. */
export function desktopHumanFollowUp(raw: Record<string, unknown>, sessionId: string): string | undefined {
  if (raw.type !== 'attachment' || raw.entrypoint !== 'claude-desktop' || raw.sessionId !== sessionId ||
      raw.isMeta || raw.isSidechain || raw.agent_id || raw.teamName || raw.parent_tool_use_id != null ||
      raw.isCompactSummary || raw.isVisibleInTranscriptOnly || !object(raw.attachment)) return;
  const a = raw.attachment;
  if (a.type !== 'queued_command' || a.commandMode !== 'prompt' || a.humanTurn !== true || a.isMeta ||
      !object(a.origin) || a.origin.kind !== 'human' || typeof a.prompt !== 'string' || !a.prompt.trim()) return;
  return a.prompt;
}

/** A peer envelope is metadata. Only match it against a locally recorded send,
 * and return our own text, never the system wrapper or an arbitrary peer's body. */
export function desktopEcho(raw: Record<string, unknown>, sessionId: string, sent: ReadonlyMap<string, DesktopText>): DesktopText | undefined {
  if (raw.entrypoint !== 'claude-desktop' || raw.sessionId !== sessionId || raw.isSidechain ||
      raw.agent_id || raw.teamName || raw.parent_tool_use_id != null) return;
  // At a tool boundary Desktop records the peer as a queued_command attachment.
  // A queue-operation alone has no peer identity and must never become chat history.
  const queued = raw.type === 'attachment' && object(raw.attachment) ? raw.attachment : undefined;
  const origin = queued ? queued.origin : raw.origin;
  if (!object(origin) || origin.kind !== 'peer' || typeof origin.msg_id !== 'string') return;
  const item = sent.get(origin.msg_id);
  if (!item || item.sessionId !== sessionId || item.messageId !== origin.msg_id || !uuid.test(item.messageId) ||
      item.sender !== origin.from || !item.text.trim()) return;
  if (queued) return queued.type === 'queued_command' && queued.commandMode === 'prompt' &&
    queued.isMeta === true && queued.prompt === item.text ? item : undefined;
  if (raw.type !== 'user' || raw.isMeta !== true || raw.turnOrigin !== 'peer' || raw.promptSource !== 'system' ||
      !object(raw.message) || raw.message.role !== 'user' || typeof raw.message.content !== 'string') return;
  if (raw.message.content.startsWith(`Another Claude session sent a message:\n${item.text}\n\nThis came from another Claude session — `)) return item;
}
