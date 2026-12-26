#!/usr/bin/env node
// An explicit Linux/WSL smoke test. No server, no HTTP routes, no CLI fallback.
// The only accepted inputs are a scratch session UUID and an 8-character seed.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { userInfo } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { classifyDesktop, readMarker } from './desktop-presence.mjs';
import { challenge, initialPrompt, requireLab, verifyReceipt, verifySeed } from './desktop-loopback-protocol.mjs';

const { uid, homedir: home } = userInfo();
const root = path.join(home, '.claude');
const dir = path.join(root, 'sessions');
const cache = path.join(home, '.cache', 'agentrelay-desktop-loopback');
const build = process.env.AGENTRELAY_DESKTOP_LAB_BUILD || fileURLToPath(new URL('../../gateway/dist-server', import.meta.url));
const load = name => import(pathToFileURL(path.join(build, 'server/providers/claude', name + '.js')).href);

async function privateDir(directory) {
  const stat = await fs.lstat(directory);
  requireLab(stat.isDirectory() && stat.uid === uid && !(stat.mode & 0o077) && await fs.realpath(directory) === directory);
}

export async function resolveTarget(id, { allowBusy = false } = {}) {
  await privateDir(dir);
  const files = (await fs.readdir(dir)).filter(file => file.endsWith('.json'));
  const markers = [];
  for (const file of files) {
    const item = await readMarker(path.join(dir, file), uid, true, true);
    if (item.sessionId === id) requireLab(file === item.pid + '.json');
    markers.push(item);
  }
  const marker = markers.find(item => item.sessionId === id);
  requireLab(marker && (allowBusy || marker.status === 'idle') && marker.entrypoint === 'claude-desktop' && marker.messagingSocketPath &&
    markers.filter(item => item.sessionId === id || item.messagingSocketPath === marker.messagingSocketPath).length === 1);
  requireLab(marker.cwd.startsWith(path.join(home, '.config/Claude/scratch-workspaces') + '/') &&
    await fs.realpath(marker.cwd) === marker.cwd && (await fs.lstat(marker.cwd)).isDirectory());
  const { readSessionProcesses } = await load('session-processes');
  const match = classifyDesktop(marker, await readSessionProcesses());
  requireLab(match.state === 'desktopObserved');
  const transcriptRoot = path.join(root, 'projects');
  const folder = path.join(transcriptRoot, marker.cwd.replace(/[^a-zA-Z0-9]/g, '-'));
  const file = path.join(folder, id + '.jsonl');
  requireLab(await fs.realpath(file) === file);
  return { marker, pid: match.pid, session: { id, file, transcriptRoot, project: { cwd: marker.cwd } } };
}

export async function snapshot(file) {
  const { openLocalFile } = await import(pathToFileURL(path.join(build, 'server/file-access.js')).href);
  const opened = await openLocalFile(file);
  try {
    const stat = await opened.handle.stat({ bigint: true });
    requireLab(Number(stat.uid) === uid && stat.size > 0n && stat.size <= 16n * 1024n * 1024n);
    const data = await opened.read(Number(stat.size));
    requireLab(data.length === Number(stat.size) && data.at(-1) === 10);
    const rows = data.toString('utf8').trimEnd().split('\n').map(row => JSON.parse(row));
    const stamp = [stat.dev, stat.ino, stat.size, stat.mtimeNs].map(String);
    return { rows, stamp };
  } finally { await opened.close(); }
}

export function dispatch(request) {
  const helper = fileURLToPath(new URL('./desktop-loopback-peer.py', import.meta.url));
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-I', '-B', helper], { timeout: 5000, windowsHide: true },
      error => error ? reject(error) : resolve(request.marker.sessionId));
    child.stdin.on('error', reject);
    child.stdin.end(JSON.stringify(request));
  });
}

async function run() {
  const [id, seed, action = '--check'] = process.argv.slice(2);
  requireLab(process.platform === 'linux' && process.argv.length <= 5 && ['--check', '--send-once'].includes(action));
  const { parseId, readJson, writeJson } = await load('state');
  const { desktopTextFrame, desktopEcho } = await load('desktop-inbox');
  const { ClaudeOperations } = await load('operations');
  const { readClaudeHistory } = await load('history');
  requireLab(id === parseId(id) && initialPrompt(seed));
  const { marker, pid, session } = await resolveTarget(id);
  const { rows, stamp } = await snapshot(session.file);
  const plan = path.join(cache, id + '.json');
  const exists = await fs.lstat(cache).catch(e => { if (e.code !== 'ENOENT') throw e; });
  if (exists) await privateDir(cache);
  let intent = exists && await readJson(plan, 1024).catch(e => { if (e.code !== 'ENOENT') throw e; });
  let status = 'unconfirmed';
  if (!intent) {
    const base = verifySeed(rows, marker, seed, desktopEcho);
    if (action === '--check') return { stage: 'ready', originalTurns: rows.filter(r => r.type === 'assistant').length };
    await fs.mkdir(cache, { recursive: true, mode: 0o700 });
    await privateDir(cache);
    intent = { id: randomUUID(), after: base.uuid };
    // Reserve the single lab attempt before the first write. Interruptions
    // including a crash before operations.run must not allow a second send.
    await writeJson(plan, intent, true);
    const frame = desktopTextFrame(outgoing(id, intent));
    const op = await new ClaudeOperations(cache).run(intent.id, 'send', id, frame.message, async () => {
      const current = await resolveTarget(id);
      requireLab(current.pid === pid && JSON.stringify(current.marker) === JSON.stringify(marker));
      return dispatch({ marker, pid, frame, log: session.file, stamp });
    });
    status = op.status;
    console.log(JSON.stringify({ dispatch: status }));
  }
  parseId(intent.id);
  const baseIndex = rows.findIndex(r => r.uuid === intent.after);
  requireLab(baseIndex >= 0);
  requireLab(verifySeed(rows.slice(0, baseIndex + 1), marker, seed, desktopEcho).uuid === intent.after);
  const sent = outgoing(id, intent);
  const expected = 'PONG-' + tagOf(intent.id) + ' READY-' + seed;
  const deadline = Date.now() + (status === 'accepted' ? 20000 : 0);
  let result;
  do {
    const after = await snapshot(session.file);
    requireLab(after.stamp[0] === stamp[0] && after.stamp[1] === stamp[1] &&
      after.rows[baseIndex]?.uuid === intent.after);
    const receipt = verifyReceipt(after.rows, after.rows[baseIndex], sent, expected, desktopEcho);
    result = { stage: receipt.stage };
    if (receipt.stage === 'replied') {
      const { items } = await readClaudeHistory(session, {}, [sent]);
      const pos = items.findIndex(r => r.id === receipt.incoming.uuid + ':text:0' && r.text === sent.text);
      const answer = items[pos + 1];
      const historyPair = pos >= 0 && answer?.id === receipt.answer.uuid + ':text:0' && answer.text === expected;
      const elapsedMs = Date.parse(receipt.answer.timestamp) - Date.parse(receipt.incoming.timestamp);
      const current = await readMarker(path.join(dir, marker.pid + '.json'), uid, true, true);
      const { readSessionProcesses } = await load('session-processes');
      const sameProcess = current.sessionId === id && current.procStart === marker.procStart &&
        classifyDesktop(current, await readSessionProcesses()).pid === pid;
      return { stage: 'replied', elapsedMs, historyPair, sameProcess, contextMatched: true,
        singleEcho: items.filter(item => item.kind === 'user' && item.text === sent.text).length === 1 };
    }
    if (Date.now() >= deadline) break;
    await delay(400);
  } while (true);
  return result;
}

function tagOf(id) { return id.replaceAll('-', '').slice(0, 10).toUpperCase(); }
function outgoing(sessionId, intent) {
  return { sessionId, messageId: intent.id, sender: 'AgentRelay-Test', text: challenge(tagOf(intent.id)) };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) try {
  const result = await run();
  console.log(JSON.stringify(result));
  if (result.stage !== 'ready' && !(result.historyPair && result.sameProcess && result.singleEcho)) process.exitCode = 2;
} catch {
  console.error('未能核实测试状态。请只读检查原会话，切勿补发。');
  process.exitCode = 1;
}
