#!/usr/bin/env node
// Standalone diagnostic for Linux/WSL. Never authorizes a resume or a send.
// No CLI, hooks, network calls or socket connections. Only counts leave the check.
import { constants } from 'node:fs';
import fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const domainShape = /^linux:([a-f\d-]{32,36}):(pid:\[\d+\])$/i;
const uuid = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
const maxBytes = 16 * 1024;
const desktop = entry => ['claude-desktop', 'claude-desktop-3p'].includes(entry);
const knownId = value => typeof value === 'string' && uuid.test(value);

// The same process has different IDs inside and outside a desktop sandbox.
// An outer boot ID mismatch alone cannot prove that a nested writer exited.
export function classifyDesktop(marker, snapshot) {
  const domain = typeof marker.pidDomain === 'string' && domainShape.exec(marker.pidDomain);
  if (snapshot.platform !== 'linux' || !domain || !knownId(marker.sessionId) ||
      !Number.isSafeInteger(marker.pid) || marker.pid <= 0 || !desktop(marker.entrypoint) ||
      !/^[1-9]\d{0,19}$/.test(String(marker.procStart)) || !snapshot.namespace || !snapshot.boot) {
    return { state: 'unverified' };
  }
  const namespace = domain[2];
  const nested = namespace !== snapshot.namespace;
  const bootMismatch = domain[1].replaceAll('-', '').toLowerCase() !== snapshot.boot;
  const byPid = snapshot.rows.filter(p => (nested ? p.namespacePid : p.pid) === marker.pid);
  if (byPid.some(p => !p.namespace)) return { state: 'unverified' };
  const candidates = byPid.filter(p => p.namespace === namespace);
  if (candidates.some(p => !p.start)) return { state: 'unverified' };
  const exact = candidates.filter(p => p.start === String(marker.procStart));
  if (!exact.length) return { state: 'noMatch' };
  if (exact.length > 1) return { state: 'ambiguous' };
  const proc = exact[0];
  if ((bootMismatch && !nested) || proc.name !== 'claude') return { state: 'unverified' };

  // Require a stable, acyclic chain back to the Desktop host, not merely
  // a CLI with a similar name, or an old marker left by another session.
  const visited = new Set([proc.pid]);
  let row = proc;
  for (let i = 0; i < 32; i++) {
    const parent = snapshot.rows.find(p => p.pid === row.parentPid);
    if (!parent || visited.has(parent.pid) || parent.namespace !== namespace ||
        !/^\d+$/.test(parent.start ?? '') || BigInt(parent.start) > BigInt(row.start)) break;
    if (parent.name === 'claude-desktop') return {
      state: 'desktopObserved', pid: proc.pid, bootMismatch, nested,
      samePid: proc.pid === marker.pid,
    };
    visited.add(parent.pid);
    row = parent;
  }
  return { state: 'unverified' };
}

export async function readMarker(file, uid, privateDirectory, includeTarget = false) {
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    // Claude creates 0664 records beneath its private 0700 sessions directory.
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || info.size > maxBytes ||
        (info.mode & 0o002) || (!privateDirectory && (info.mode & 0o020))) throw Error();
    const buf = Buffer.alloc(maxBytes + 1);
    const { bytesRead } = await handle.read(buf, 0, buf.length, 0);
    if (bytesRead !== info.size) throw Error();
    const obj = JSON.parse(buf.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, ''));
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error();
    const { entrypoint, pid, pidDomain, procStart, sessionId, messagingSocketPath } = obj;
    return { entrypoint, pid, pidDomain, procStart, sessionId, messagingSocketPath,
      ...(includeTarget ? { status: obj.status, cwd: obj.cwd } : {}) };
  } finally { await handle.close(); }
}

async function inboxFileExists(name, uid) {
  if (typeof name !== 'string' || !path.isAbsolute(name) || name.length > 4096 ||
      name.includes('\0') || path.normalize(name) !== name || name.startsWith('//')) return false;
  const stat = await fs.lstat(name).catch(() => null);
  return Boolean(stat?.isSocket() && stat.uid === uid);
}

export async function inspectDesktop({ home, uid, readProcesses, previousCheck, readMarkerFile = readMarker,
  inboxExists = inboxFileExists }) {
  const directory = path.join(home, 'sessions');
  const report = { readOnly: true, desktopObserved: 0, nested: 0, differentPid: 0, differentBoot: 0,
    inboxFiles: 0, ambiguous: 0, unverified: 0, noMatch: 0, unreadable: 0, changed: 0,
    guardAllowed: 0, guardBlocked: 0, guardUnknown: 0 };
  const info = await fs.lstat(directory);
  if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o022)) throw Error();
  const privateDirectory = (info.mode & 0o077) === 0;
  const files = (await fs.readdir(directory)).filter(n => n.endsWith('.json'));
  if (files.length > 2048) throw Error();
  const before = await readProcesses();
  const entries = [];
  for (const file of files) {
    const name = path.join(directory, file);
    try {
      const marker = await readMarkerFile(name, uid, privateDirectory);
      if (!desktop(marker.entrypoint)) continue;
      const match = classifyDesktop(marker, before);
      if (match.state !== 'desktopObserved') { report[match.state]++; continue; }
      entries.push({ name, marker, match });
    } catch { report.unreadable++; }
  }
  const after = await readProcesses();
  if (before.boot !== after.boot || before.namespace !== after.namespace) throw Error();
  const duplicates = new Set();
  for (const { name, marker, match } of entries) {
    const id = marker.sessionId.toLowerCase();
    const now = await readMarkerFile(name, uid, privateDirectory).catch(() => undefined);
    if (!now || JSON.stringify(now) !== JSON.stringify(marker) ||
        classifyDesktop(now, after).pid !== match.pid) { report.changed++; continue; }
    if (entries.some(e => e.name !== name && (e.match.pid === match.pid ||
        e.marker.sessionId.toLowerCase() === id || (marker.messagingSocketPath &&
        e.marker.messagingSocketPath === marker.messagingSocketPath)))) {
      duplicates.add(id);
      continue;
    }
    report.desktopObserved++;
    if (match.nested) report.nested++;
    if (!match.samePid) report.differentPid++;
    if (match.bootMismatch) report.differentBoot++;
    if (await inboxExists(marker.messagingSocketPath, uid)) report.inboxFiles++;
    // The existing guard only reads session markers and the supplied process
    // snapshot. It neither claims the session nor opens its transport.
    try {
      await previousCheck(home, id, true, undefined, async () => after);
      report.guardAllowed++;
    } catch (e) {
      if (e?.code === 'conversation_open_elsewhere') report.guardBlocked++;
      else report.guardUnknown++;
    }
  }
  report.ambiguous += duplicates.size;
  const incomplete = report.ambiguous + report.unverified + report.unreadable + report.changed + report.guardUnknown;
  return { ...report, verdict: report.guardAllowed ? 'guard-disagreement' : incomplete ? 'inconclusive' : 'no-disagreement-observed' };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    if (process.platform !== 'linux' || process.argv.length !== 2) throw Error();
    const { readSessionProcesses } = await import('../../gateway/dist-server/server/providers/claude/session-processes.js');
    const { assertClaudeSessionAvailable } = await import('../../gateway/dist-server/server/providers/claude/session-occupancy.js');
    const user = userInfo();
    const summary = await inspectDesktop({ home: path.join(user.homedir, '.claude'), uid: user.uid,
      readProcesses: readSessionProcesses, previousCheck: assertClaudeSessionAvailable });
    console.log(JSON.stringify(summary, null, 2));
    if (summary.verdict === 'guard-disagreement') process.exitCode = 3;
    else if (summary.verdict === 'inconclusive') process.exitCode = 2;
  } catch {
    console.error('只读识别未完成。请核对 Linux 或 WSL 环境、网关编译文件和会话目录。');
    process.exitCode = 1;
  }
}
