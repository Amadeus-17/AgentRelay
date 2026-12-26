import fs from 'node:fs/promises';
import path from 'node:path';
import { openLocalFile } from '../../file-access.js';
import { type SessionProcess, type SessionProcesses, readSessionProcesses } from './session-processes.js';
import { ClaudeError, record, uuid } from './state.js';

export const conversationOpenElsewhere = 'conversation_open_elsewhere';
const occupiedMessage = '这条会话正在电脑上打开，手机发送会造成分叉。请先在电脑上关闭这个会话，或新建会话。草稿已保留。';
const uncertainMessage = '暂时无法确认电脑上是否打开了这条会话。请先关闭电脑上的会话，或新建会话。草稿已保留。';
const maxRecordBytes = 16 * 1024;

interface NativeSession {
  pid: number;
  sessionId: string;
  procStart?: string;
  pidDomain?: string;
}

async function readNativeSession(filename: string): Promise<NativeSession> {
  const file = await openLocalFile(filename);
  try {
    if (file.info.size > maxRecordBytes) throw new Error('Native session record too large');
    const value = record(JSON.parse((await file.read(maxRecordBytes)).toString('utf8').replace(/^\uFEFF/, '')));
    const { pid, sessionId, procStart, pidDomain } = value;
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff ||
        typeof sessionId !== 'string' || !uuid.test(sessionId) ||
        (procStart !== undefined && !(typeof procStart === 'string' && procStart.length > 0 && procStart.length <= 64) &&
          !(typeof procStart === 'number' && Number.isSafeInteger(procStart) && procStart > 0)) ||
        (pidDomain !== undefined && !(typeof pidDomain === 'string' && pidDomain.length > 0 && pidDomain.length <= 128))) {
      throw new Error('Unknown native session record');
    }
    return { pid, sessionId: sessionId.toLowerCase(), ...(procStart !== undefined ? { procStart: String(procStart) } : {}),
      ...(typeof pidDomain === 'string' ? { pidDomain } : {}) };
  } finally { await file.close(); }
}

async function readNativeSessions(claudeHome: string): Promise<{ complete: boolean; records: NativeSession[] }> {
  const records: NativeSession[] = [];
  try {
    const directory = path.join(await fs.realpath(claudeHome), 'sessions');
    const info = await fs.lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink()) return { complete: false, records };
    const names = (await fs.readdir(directory)).filter(name => name.toLowerCase().endsWith('.json'));
    if (names.length > 2048) return { complete: false, records };
    let complete = true;
    for (const name of names) {
      try { records.push(await readNativeSession(path.join(directory, name))); }
      catch { complete = false; }
    }
    return { complete, records };
  } catch { return { complete: false, records }; }
}

function sessionArguments(args: string[] = []): string[] {
  const sessions: string[] = [];
  for (let index = 1; index < args.length; index++) {
    const arg = args[index]!;
    if (arg === '--') {
      // Bubblewrap forwards its command, including the CLI's real argv.
      if (!/(?:^|[/\\])bwrap(?:\.exe)?$/i.test(args[0] ?? '')) break;
      continue;
    }
    const match = /^--(?:resume|session-id)(?:=(.*))?$/.exec(arg);
    const id = match && (match[1] ?? args[index + 1]);
    if (id && uuid.test(id)) sessions.push(id.toLowerCase());
  }
  return sessions;
}

function sameStart(mark: string | undefined, process: SessionProcess, platform: SessionProcesses['platform']): boolean | undefined {
  if (mark === undefined) return true;
  if (process.start === undefined) return;
  if (platform === 'linux') return /^\d+$/.test(mark) ? BigInt(mark) === BigInt(process.start) : undefined;
  if (/^\d{18}$/.test(mark)) return mark === process.start;
  if (/^\d{13}$/.test(mark)) return Number(mark) === process.unixMs;
  if (/^\d{4}-\d{2}-\d{2}T.+Z$/i.test(mark) && Number.isFinite(Date.parse(mark))) return Date.parse(mark) === process.unixMs;
}

function candidates(marker: NativeSession, processes: SessionProcesses): { rows: SessionProcess[]; uncertain: boolean } {
  const host = processes.rows;
  if (processes.platform === 'win32')
    return { rows: host.filter(row => row.pid === marker.pid), uncertain: Boolean(marker.pidDomain?.startsWith('linux:')) };
  if (!marker.pidDomain) return { rows: host.filter(row => row.pid === marker.pid || row.namespacePid === marker.pid), uncertain: false };
  const domain = /^linux:([a-f\d-]{32,36}):(pid:\[\d+\])$/i.exec(marker.pidDomain);
  if (!domain) return { rows: host.filter(row => row.pid === marker.pid || row.namespacePid === marker.pid), uncertain: true };
  const namespace = domain[2];
  if (namespace === processes.namespace) {
    if (domain[1]!.replaceAll('-', '').toLowerCase() !== processes.boot) return { rows: [], uncertain: false };
    return { rows: host.filter(row => row.pid === marker.pid), uncertain: false };
  }
  // Desktop's sandbox can expose a different boot ID. Compare its namespace,
  // inner PID and (in the caller) start time before treating a writer as gone.
  return { rows: host.filter(row => row.namespacePid === marker.pid && row.namespace === namespace),
    uncertain: host.some(row => row.namespacePid === marker.pid && row.namespace === '') };
}

function ownedProcesses(processes: SessionProcesses, launcherPid?: number): (process: SessionProcess) => boolean {
  const identities = new Map(processes.rows.map(process => [process.pid, process]));
  const launcher = launcherPid === undefined ? undefined : identities.get(launcherPid);
  if (!launcher?.start || launcher.parentPid !== process.pid) return () => false;
  return (row) => {
    let current: SessionProcess | undefined = row;
    for (let depth = 0; current && depth < 64; depth++) {
      if (current.pid === launcher.pid) return true;
      const parent: SessionProcess | undefined = identities.get(current.parentPid);
      if (!parent?.start || !current.start || parent.pid === current.pid || BigInt(parent.start) > BigInt(current.start)) return false;
      current = parent;
    }
    return false;
  };
}

function mayBeClaude(process: SessionProcess): boolean {
  if (/^claude(?:[-_]code)?(?:\.exe)?$/i.test(process.name)) return true;
  if (!process.argv && /^(?:node|bun|bwrap)(?:\.exe)?$/i.test(process.name)) return true;
  return Boolean(process.argv?.some(arg => /(?:^|[/\\])(?:claude|claude-code)(?:[/\\])(?:versions|cli\.(?:c?js|mjs))(?:$|[/\\])/i.test(arg)));
}

export async function assertClaudeSessionAvailable(claudeHome: string, sessionId: string, resume: boolean,
  launcherPid?: number, readProcesses = readSessionProcesses): Promise<void> {
  const target = sessionId.toLowerCase();
  const records = await readNativeSessions(claudeHome);
  let processes: SessionProcesses;
  try { processes = await readProcesses(); }
  catch { throw new ClaudeError(409, conversationOpenElsewhere, uncertainMessage); }
  const own = ownedProcesses(processes, launcherPid);
  const recognized = new Set<number>();
  let uncertain = false;
  for (const marker of records.records) {
    const { rows, uncertain: unknownDomain } = candidates(marker, processes);
    const relevant = marker.sessionId === target;
    if (relevant && unknownDomain) uncertain = true;
    for (const row of rows) {
      const stillSame = sameStart(marker.procStart, row, processes.platform);
      if (stillSame === false) continue;
      if (!unknownDomain && stillSame) recognized.add(row.pid);
      if (!relevant || own(row)) continue;
      if (stillSame && !unknownDomain) throw new ClaudeError(409, conversationOpenElsewhere, occupiedMessage);
      uncertain = true;
    }
  }
  for (const row of processes.rows) {
    if (own(row)) continue;
    const flags = sessionArguments(row.argv);
    if (flags.includes(target)) throw new ClaudeError(409, conversationOpenElsewhere, occupiedMessage);
    // A Desktop or interactive CLI can receive its session ID over stdin.
    if (resume && !records.complete && !recognized.has(row.pid) && mayBeClaude(row) && !flags.length) uncertain = true;
  }
  if (uncertain) throw new ClaudeError(409, conversationOpenElsewhere, uncertainMessage);
}
