import type { ServerMessage } from '../../gateway/src/shared/protocol';

let previous: string | undefined;
let decoded: ServerMessage | undefined;

/** Native listeners receive the same frame in succession; parse one shared immutable snapshot. */
export function decodeChatFrame(frame: string): ServerMessage | undefined {
  if (frame === previous) return decoded;
  if (frame.length > 4 * 1_048_576) { previous = undefined; decoded = undefined; return; }
  previous = frame; decoded = undefined;
  try {
    const value = JSON.parse(frame);
    if (value && typeof value.type === 'string') decoded = value;
  } catch { /* Invalid frames are not actionable. */ }
  return decoded;
}
if (typeof window !== 'undefined') window.addEventListener('agentrelay-forget', () => { previous = undefined; decoded = undefined; });
