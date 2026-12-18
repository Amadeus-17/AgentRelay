import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { promisify } from 'node:util';
import { systemEnvironment, windowsPowerShell } from '../../system-process.js';

export interface SessionProcess {
  pid: number;
  parentPid: number;
  start?: string;
  name: string;
  argv?: string[];
  unixMs?: number;
  namespacePid?: number;
  namespace?: string;
}

export type SessionProcesses = {
  platform: 'linux' | 'win32';
  boot?: string;
  namespace?: string;
  rows: SessionProcess[];
};

function gone(error: unknown): boolean {
  return ['ENOENT', 'ESRCH'].includes((error as NodeJS.ErrnoException).code ?? '');
}

function procStat(pid: number, value: string): SessionProcess | undefined {
  const end = value.lastIndexOf(') ');
  if (end < 0) throw new Error('Invalid Linux process record');
  const fields = value.slice(end + 2).split(' ');
  const start = fields[19];
  const parentPid = Number(fields[1]);
  if (!start || !/^\d+$/.test(start) || !Number.isSafeInteger(parentPid) || parentPid < 0) throw new Error('Incomplete Linux process record');
  if (fields[0] === 'Z' || fields[0] === 'X') return;
  return { pid, parentPid, start, name: value.slice(value.indexOf('(') + 1, end) };
}

async function linuxProcesses(): Promise<SessionProcesses> {
  const boot = (await fs.readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim().replaceAll('-', '').toLowerCase();
  const namespace = await fs.readlink('/proc/self/ns/pid');
  if (!/^[a-f\d]{32}$/.test(boot) || !/^pid:\[\d+\]$/.test(namespace)) throw new Error('Invalid Linux process domain');
  const pids = (await fs.readdir('/proc')).filter(name => /^[1-9]\d*$/.test(name));
  if (!pids.includes(String(process.pid)) || pids.length > 16_384) throw new Error('Linux process list unavailable');
  const rows: SessionProcess[] = [];
  for (const id of pids) {
    const proc = '/proc/' + id;
    try {
      const row = procStat(Number(id), await fs.readFile(proc + '/stat', 'utf8'));
      if (!row) continue;
      const status = await fs.readFile(proc + '/status', 'utf8');
      const nsPids = /^NSpid:\s+([^\r\n]+)/m.exec(status)?.[1]?.trim().split(/\s+/).map(Number);
      if (!nsPids?.length || nsPids[0] !== row.pid || nsPids.some(pid => !Number.isSafeInteger(pid) || pid < 1)) {
        throw new Error('Invalid Linux PID namespace list');
      }
      row.namespacePid = nsPids.at(-1)!;
      if (nsPids.length === 1) row.namespace = namespace;
      else row.namespace = await fs.readlink(proc + '/ns/pid').catch(error => {
        if (gone(error)) throw error;
        return ''; // A matching record in an opaque namespace remains ambiguous.
      });
      const uid = /^Uid:\s+(\d+)/m.exec(status)?.[1];
      if (uid === String(process.getuid?.()) || /claude/i.test(row.name)) {
        const args = await fs.readFile(proc + '/cmdline', 'utf8').catch(error => {
          if (gone(error)) throw error;
          return undefined;
        });
        if (args !== undefined) row.argv = args.split('\0').filter(Boolean);
      }
      // A process can disappear and the number can be reused during inspection.
      const current = procStat(row.pid, await fs.readFile(proc + '/stat', 'utf8'));
      if (!current) continue;
      if (current.start !== row.start || current.parentPid !== row.parentPid) throw new Error('Linux process identity changed');
      rows.push(row);
    } catch (error) {
      if (!gone(error)) throw error;
    }
  }
  if (!rows.some(row => row.pid === process.pid)) throw new Error('Linux process scan incomplete');
  return { platform: 'linux', boot, namespace, rows };
}

// The local process listing is used only in memory. PowerShell outputs only
// relevant executable arguments and never copies a gateway-auth environment.
const windowsQuery = String.raw`
$ErrorActionPreference='Stop'
[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$items=Get-CimInstance -ClassName Win32_Process -Property Name,ProcessId,ParentProcessId,CreationDate,CommandLine
@($items | ForEach-Object {
    if ($_.ProcessId -gt 0) {
        $start=$null; $unixMs=$null
        if ($_.CreationDate) {
            $utc=$_.CreationDate.ToUniversalTime()
            $start=$utc.ToFileTimeUtc().ToString()
            $unixMs=([DateTimeOffset]$utc).ToUnixTimeMilliseconds()
        }
        $command=$null
        if ($_.Name -match 'claude|^(node|bun|cmd|powershell|pwsh|bash|sh|wsl)\.exe$' -or
            $_.CommandLine -match '(?i)(?:--resume|--session-id)(?:=|\s)') { $command=$_.CommandLine }
        @{ pid=[int]$_.ProcessId; parentPid=[int]$_.ParentProcessId; name=$_.Name; start=$start; unixMs=$unixMs; command=$command }
    }
}) | ConvertTo-Json -Compress -Depth 3
`;

export function windowsSessionArgv(command: string): string[] {
  // Only tokens with exact UUID values matter. Keep quoted whitespace inside a token.
  return (command.match(/(?:"[^"]*"|[^"\s])+/g) ?? []).map(token => token.replaceAll('"', ''));
}

async function windowsProcesses(): Promise<SessionProcesses> {
  const { stdout } = await promisify(execFile)(windowsPowerShell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand',
    Buffer.from(windowsQuery, 'utf16le').toString('base64')], {
    windowsHide: true, timeout: 7_500, maxBuffer: 2 * 1024 * 1024, env: systemEnvironment(),
  });
  const input: unknown = JSON.parse(stdout);
  if (!Array.isArray(input) || input.length > 16_384) throw new Error('Invalid Windows process list');
  const rows: SessionProcess[] = input.map(row => {
    if (!Number.isSafeInteger(row?.pid) || row.pid < 1 || !Number.isSafeInteger(row.parentPid) || row.parentPid < 0 ||
      typeof row.name !== 'string' || (row.start !== null && (typeof row.start !== 'string' || !/^\d{18}$/.test(row.start))) ||
      (row.unixMs !== null && !Number.isSafeInteger(row.unixMs))) throw new Error('Invalid Windows process record');
    const { pid, parentPid, name, start, unixMs, command } = row;
    return { pid, parentPid, name, ...(start !== null ? { start, unixMs } : {}),
      ...(typeof command === 'string' ? { argv: windowsSessionArgv(command) } : {}) };
  });
  if (!rows.some(row => row.pid === process.pid)) throw new Error('Windows process scan incomplete');
  return { platform: 'win32', rows };
}

export async function readSessionProcesses(): Promise<SessionProcesses> {
  if (process.platform === 'linux') return linuxProcesses();
  if (process.platform === 'win32') return windowsProcesses();
  throw new Error('Unsupported Claude process scan');
}
