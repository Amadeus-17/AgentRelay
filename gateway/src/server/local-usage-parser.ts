import { createHash } from 'node:crypto';
import { addUsage, emptyUsage, hourMs, type UsageCounts, type UsageProject, type UsageTool } from '../shared/local-usage.js';

type Row = Record<string, unknown>;
type Bucket = { hour: number; model: string | null; counts: UsageCounts };
type Turn = { hour: number; model: string | null };
export type UsageFileState = {
  cwd?: string;
  session?: string;
  model: string | null;
  modern: boolean;
  legacyStamp?: string;
  turns: Record<string, Turn>;
  responses: Record<string, true>;
  buckets: Record<string, Bucket>;
  lastAgStep: number;
  pendingAgTurn?: number;
};

export function newUsageFile(): UsageFileState {
  return { model: null, modern: false, turns: {}, responses: {}, buckets: {}, lastAgStep: -1 };
}

const record = (value: unknown): Row => value && typeof value === 'object' && !Array.isArray(value) ? value as Row : {};
const count = (value: unknown) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
const model = (value: unknown) => typeof value === 'string' && /^[a-z\d][a-z\d._:/+@-]{0,159}$/i.test(value) ? value : null;
const id = (value: unknown) => typeof value === 'string' && /^[a-z\d][a-z\d_-]{0,179}$/i.test(value) ? value : undefined;
const inHour = (value: unknown) => {
  const at = typeof value === 'string' ? Date.parse(value) : NaN;
  return Number.isFinite(at) ? Math.floor(at / hourMs) * hourMs : undefined;
};

export function projectFromCwd(cwd: string | undefined): UsageProject {
  if (!cwd) return { id: 'codex-unassigned', name: '未归类' };
  const normal = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  const canonical = /^[a-z]:\//i.test(normal) ? normal.toLowerCase() : normal;
  return { id: 'cwd-' + createHash('sha256').update(canonical).digest('hex').slice(0, 24),
    name: normal.split('/').at(-1)?.slice(0, 100) || '根目录' };
}

function bucket(state: UsageFileState, hour: number, modelId: string | null): UsageCounts {
  const key = `${hour}\0${modelId ?? ''}`;
  return (state.buckets[key] ??= { hour, model: modelId, counts: emptyUsage() }).counts;
}

function usage(value: unknown, tool: UsageTool): UsageCounts | undefined {
  const row = record(value);
  const input = count(row.input_tokens);
  const cache = count(tool === 'codex' ? row.cached_input_tokens : row.cache_read_tokens);
  const output = count(row.output_tokens);
  if (input === undefined && cache === undefined && output === undefined) return;
  // Antigravity records cache reads separately from newly processed input.
  const gross = (input ?? 0) + (tool === 'antigravity' ? cache ?? 0 : 0);
  const cached = Math.min(gross, cache ?? 0);
  return { grossInput: gross, cachedInput: cached, newInput: gross - cached, output: output ?? 0, calls: 1, turns: 0 };
}

function codex(state: UsageFileState, row: Row) {
  const data = record(row.payload);
  if (row.type === 'session_meta') {
    if (typeof data.cwd === 'string' && data.cwd.length <= 4096 && !/[\x00-\x1f\x7f]/.test(data.cwd)) state.cwd = data.cwd;
    const session = id(data.id) ?? id(data.session_id);
    if (session) state.session = session;
    return;
  }
  const turnKey = id(data.turn_id);
  if (row.type === 'turn_context') {
    state.model = model(data.model);
    const turn = turnKey && Object.hasOwn(state.turns, turnKey) ? state.turns[turnKey] : undefined;
    if (turn && state.model && !turn.model) {
      bucket(state, turn.hour, null).turns--;
      turn.model = state.model;
      bucket(state, turn.hour, state.model).turns++;
    }
    return;
  }
  const hour = inHour(row.timestamp);
  if (hour === undefined) return;
  if (row.type === 'token_usage_record') {
    if (state.session && id(data.thread_id) && data.thread_id !== state.session) return;
    state.modern = true;
    const response = id(data.response_id);
    const counts = usage(data.usage, 'codex');
    if (!counts || (response && Object.hasOwn(state.responses, response))) return;
    if (response) state.responses[response] = true;
    addUsage(bucket(state, hour, (turnKey ? state.turns[turnKey]?.model : null) ?? state.model), counts);
    return;
  }
  if (row.type !== 'event_msg') return;
  if (data.type === 'task_started') {
    const key = turnKey ?? `started:${row.timestamp}`;
    if (Object.hasOwn(state.turns, key)) return;
    state.turns[key] = { hour, model: null };
    bucket(state, hour, null).turns++;
  } else if (data.type === 'token_count' && !state.modern) {
    const info = record(data.info);
    const counts = usage(info.last_token_usage, 'codex');
    if (!counts || totalIsEmpty(counts)) return;
    const cumulative = record(info.total_token_usage);
    const watermark = [cumulative.input_tokens, cumulative.cached_input_tokens, cumulative.output_tokens];
    // Legacy sessions repeat the same latest usage event while tools run. The
    // cumulative snapshot is a duplicate marker only, never a billable amount.
    const stamp = watermark.some(value => count(value) !== undefined)
      ? JSON.stringify(watermark) : JSON.stringify([row.timestamp, counts]);
    if (stamp === state.legacyStamp) return;
    state.legacyStamp = stamp;
    addUsage(bucket(state, hour, state.model), counts);
  }
}

const totalIsEmpty = (value: UsageCounts) => value.grossInput === 0 && value.output === 0;

function antigravity(state: UsageFileState, row: Row) {
  const hour = inHour(row.created_at);
  const step = count(row.step_index);
  if (hour === undefined || step === undefined || step <= state.lastAgStep || row.status !== 'DONE') return;
  state.lastAgStep = step;
  if (row.type === 'PLANNER_RESPONSE' && row.source === 'MODEL') {
    const counts = usage(row, 'antigravity');
    const modelId = model(row.model);
    if (counts) addUsage(bucket(state, hour, modelId), counts);
    if (state.pendingAgTurn !== undefined && modelId) {
      bucket(state, state.pendingAgTurn, null).turns--;
      bucket(state, state.pendingAgTurn, modelId).turns++;
      delete state.pendingAgTurn;
    }
    return;
  }
  const text = typeof row.content === 'string' ? row.content.trimStart() : '';
  const direct = row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT' && text.length > 0 &&
    (!text.startsWith('<USER_SETTINGS_CHANGE>') || /(?:^|\n)<USER_REQUEST>/.test(text));
  const submitted = row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM' &&
    /(?:^|\n)<SYSTEM_MESSAGE>\r?\n\[Message\] timestamp=\S+ sender=system priority=MESSAGE_PRIORITY_HIGH content=\s*\S[\s\S]*\r?\n<\/SYSTEM_MESSAGE>\s*$/.test(text);
  if (direct || submitted) {
    bucket(state, hour, null).turns++;
    state.pendingAgTurn = hour;
  }
}

export function observeUsageLine(state: UsageFileState, tool: UsageTool, line: Buffer) {
  const prefix = line.subarray(0, 256).toString('utf8');
  if (tool === 'codex' && !/"(?:session_meta|turn_context|token_usage_record|task_started|token_count)"/.test(prefix)) return;
  if (tool === 'antigravity' && !/"(?:PLANNER_RESPONSE|USER_INPUT|SYSTEM_MESSAGE)"/.test(prefix)) return;
  let row: Row;
  try { row = record(JSON.parse(line.toString('utf8').replace(/^\uFEFF/, ''))); } catch { return; }
  if (tool === 'codex') codex(state, row);
  else antigravity(state, row);
}
