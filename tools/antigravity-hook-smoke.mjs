// Install only in an isolated QA project: node tools/antigravity-hook-smoke.mjs init <temp-workspace>
// Official format: https://antigravity.google/docs/hooks
import { appendFile, copyFile, mkdir, readFile, realpath, rename, rmdir, writeFile } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

const script = fileURLToPath(import.meta.url);
const eventNames = ['SessionStart', 'PreInvocation', 'PostInvocation', 'PreToolUse', 'PostToolUse', 'Stop'];
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const logName = 'hook-events.jsonl';
const agents = path.dirname(script);
const statePath = path.join(agents, 'hook-guide-ops.json');
const orangeMessage = 'Change the fruit to orange and reply with only the two Chinese characters for orange';
const livePhases = ['armed', 'first', 'tool', 'window'];

function samePath(actual, expected) {
  return typeof actual === 'string' && path.isAbsolute(actual) && path.relative(expected, actual) === '';
}

function shellCommand(installedScript, event) {
  if (process.platform === 'win32') {
    const args = [process.execPath, installedScript];
    // CALL re-expands shell metacharacters. Only interpolate ordinary Windows paths.
    if (args.some(arg => /[%!^&|<>"()`$\r\n]/.test(arg))) throw Error('Unsupported shell character in QA path');
    return `cmd.exe /d /c call "${process.execPath}" "${installedScript}" handle ${event}`;
  }
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  return `${quote(process.execPath)} ${quote(installedScript)} handle ${event}`;
}

async function temporaryWorkspace(workspaceArg) {
  const workspace = await realpath(workspaceArg);
  const relative = path.relative(await realpath(tmpdir()), workspace);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    throw Error('Choose a QA directory under the system temporary directory');
  }
  return workspace;
}

async function install(workspaceArg) {
  const workspace = await temporaryWorkspace(workspaceArg);
  const agents = path.join(workspace, '.agents');
  const installedScript = path.join(agents, path.basename(script));
  const events = {};
  for (const event of eventNames) {
    const handler = { type: 'command', command: shellCommand(installedScript, event), timeout: 10 };
    events[event] = event.endsWith('ToolUse') ? [{ matcher: '*', hooks: [handler] }] : [handler];
  }
  // Require a fresh project configuration. Publish hooks.json only after the recorder is ready.
  await mkdir(agents);
  await copyFile(script, installedScript, constants.COPYFILE_EXCL);
  await writeFile(path.join(agents, logName), '', { flag: 'wx', mode: 0o600 });
  const config = path.join(agents, 'hooks.json');
  await writeFile(config, JSON.stringify({ 'deskduo-qa-observer': events }, null, 2) + '\n', { flag: 'wx' });
  process.stdout.write(JSON.stringify({ workspace, config, log: path.join(agents, logName) }) + '\n');
}

function eventRecord(payload, event, workspace) {
  const roots = payload?.workspacePaths;
  if (!Array.isArray(roots) || roots.length !== 1 || !samePath(roots[0], workspace)) return;
  if (payload.hookEventName != null && payload.hookEventName !== event) return;
  if (typeof payload.conversationId !== 'string' || !uuid.test(payload.conversationId)) return;
  const { conversationId } = payload;
  const record = { observedAt: new Date().toISOString(), conversationId, hookEventName: event };
  const expected = path.join(homedir(), '.gemini', 'antigravity', 'brain', conversationId,
    '.system_generated', 'logs', 'transcript.jsonl');
  // Compare the host's path without opening or searching any transcript.
  if (samePath(payload.transcriptPath, expected)) {
    record.transcriptPath = expected;
    record.transcriptPathStatus = 'verified-path';
  } else {
    record.transcriptPathStatus = payload.transcriptPath ? 'unrecognized' : 'missing';
  }
  for (const key of ['invocationNum', 'initialNumSteps', 'stepIdx', 'executionNum']) {
    if (Number.isSafeInteger(payload[key]) && payload[key] >= 0) record[key] = payload[key];
  }
  if (event === 'Stop' && typeof payload.fullyIdle === 'boolean') record.fullyIdle = payload.fullyIdle;
  return record;
}

// Serialize journal appends, external submissions, and one-time claims. A stuck lock fails neutral.
async function locked(work) {
  const lock = path.join(agents, '.hook-guide-lock');
  const deadline = Date.now() + 350;
  for (;;) {
    try { await mkdir(lock); break; }
    catch (error) {
      if (error.code !== 'EEXIST' || Date.now() >= deadline) throw error;
      await sleep(10);
    }
  }
  try { return await work(); }
  finally { await rmdir(lock); }
}

async function readOps() {
  try { return JSON.parse(await readFile(statePath, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}

async function saveOps(ops) {
  const tmp = statePath + '.' + process.pid + '.tmp';
  await writeFile(tmp, JSON.stringify(ops, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, statePath);
}

function isLive(op) {
  return op && livePhases.includes(op.phase) && Date.now() < op.expiresAt &&
    (op.phase !== 'window' || Date.now() < op.windowEndsAt);
}

async function control(mode, conversationId, opId, baselineArg, ttlArg) {
  const workspace = await temporaryWorkspace(path.dirname(agents));
  const config = JSON.parse(await readFile(path.join(agents, 'hooks.json'), 'utf8'));
  if (config['deskduo-qa-observer']?.PreInvocation?.[0]?.command !== shellCommand(script, 'PreInvocation')) {
    throw Error('This handler is not registered in the isolated QA workspace');
  }
  if (!uuid.test(conversationId || '') || !uuid.test(opId || '')) throw Error('Use UUIDs for conversation and operation');
  await locked(async () => {
    const ops = await readOps();
    let op = ops.at(-1);
    if (mode === 'arm') {
      const ttl = Number(ttlArg);
      const baseline = Number(baselineArg);
      if (!Number.isSafeInteger(ttl) || ttl < 5 || ttl > 90) throw Error('TTL must be 5–90 seconds');
      if (isLive(op) || ops.some(previous => previous.opId === opId)) throw Error('Operation already active or ID already used');
      const journal = await readFile(path.join(agents, logName), 'utf8');
      const rows = journal.trim().split('\n').filter(Boolean).map(JSON.parse).filter(row => row.conversationId === conversationId);
      if (!Number.isSafeInteger(baseline) || rows.length !== baseline ||
          rows.at(-1)?.hookEventName !== 'Stop' || rows.at(-1).fullyIdle !== true) {
        throw Error('Baseline must match this conversation at an observed fully idle Stop');
      }
      op = { conversationId, opId, baseline, phase: 'armed', expiresAt: Date.now() + ttl * 1000 };
      ops.push(op);
    } else {
      if (!isLive(op) || op.conversationId !== conversationId || op.opId !== opId ||
          !['tool', 'window'].includes(op.phase) || op.submittedAt) {
        throw Error('No matching unsubmitted operation after a tool start');
      }
      op.submittedAt = Date.now();
    }
    await saveOps(ops);
    process.stdout.write(JSON.stringify({ workspace, ...op }) + '\n');
  });
}

async function observe(record) {
  await appendFile(path.join(agents, logName), JSON.stringify(record) + '\n');
  const ops = await readOps();
  const op = ops.at(-1);
  if (!isLive(op) || op.conversationId !== record.conversationId) return;
  const event = record.hookEventName;
  if (event === 'Stop' || event === 'SessionStart') {
    op.phase = 'closed';
  } else if (event === 'PreInvocation') {
    if (op.phase === 'armed' && record.invocationNum === 0) op.phase = 'first';
    else if (op.phase === 'tool' && record.invocationNum === 1) {
      op.phase = 'window';
      op.windowEndsAt = Math.min(op.expiresAt, Date.now() + 1500);
    } else op.phase = 'closed';
  } else if (event === 'PreToolUse' && op.phase === 'first') {
    op.phase = 'tool';
  } else return;
  await saveOps(ops);
  if (op.phase === 'window') return op;
}

async function takeSubmitted(window) {
  while (Date.now() < window.windowEndsAt) {
    const outcome = await locked(async () => {
      const ops = await readOps();
      const op = ops.at(-1);
      if (op?.opId !== window.opId || op.phase !== 'window' || !isLive(op)) return 'closed';
      if (!op.submittedAt) return 'waiting';
      op.phase = 'claimed';
      op.claimedAt = Date.now();
      await saveOps(ops);
      return 'claimed';
    });
    if (outcome !== 'waiting') return outcome === 'claimed';
    await sleep(Math.min(30, Math.max(0, window.windowEndsAt - Date.now())));
  }
  return false;
}

async function handle(event) {
  // The registered command passes the event even on hosts that omit hookEventName on stdin.
  const reply = event === 'PreToolUse' ? { decision: 'allow' } : event === 'Stop' ? { decision: 'stop' } : {};
  try {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const record = eventRecord(payload, event, path.dirname(agents));
    if (record) {
      const window = await locked(() => observe(record));
      if (window && await takeSubmitted(window)) reply.injectSteps = [{ userMessage: orangeMessage }];
    }
  } catch {
    // A diagnostic failure must not print input or interrupt the agent.
    process.stderr.write('QA hook could not record this event.\n');
  }
  process.stdout.write(JSON.stringify(reply) + '\n');
}

const [mode, arg, ...extra] = process.argv.slice(2);
if (mode === 'init' && arg) {
  await install(arg);
} else if (mode === 'handle' && eventNames.includes(arg) && path.basename(path.dirname(script)) === '.agents') {
  await handle(arg);
} else if (['arm', 'submit'].includes(mode) && path.basename(agents) === '.agents') {
  await control(mode, arg, ...extra);
} else {
  process.stderr.write('Usage: node antigravity-hook-smoke.mjs init <isolated-temp-workspace>\n');
  process.exitCode = 2;
}
