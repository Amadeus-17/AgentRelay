// Session-scoped control for an explicitly selected Claude Desktop project.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { userInfo } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
function check(value) { if (!value) throw Error('Unverified desktop control'); }

const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const read = async file => JSON.parse(await fs.readFile(file, 'utf8'));
async function publish(file, data, replace = false) {
  const temp = file + randomUUID() + '.tmp';
  await fs.writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 });
  if (replace) return fs.rename(temp, file);
  try { await fs.link(temp, file); } finally { await fs.unlink(temp); }
}
async function waitFor(check) {
  for (let i = 0; i < 32; i++) {
    const value = await check();
    if (value) return value;
    await delay(125);
  }
  throw Error('unknown outcome');
}

export function desktopInput(row, id) {
  return row?.type === 'user' && row.sessionId === id && row.entrypoint === 'claude-desktop' &&
    row.turnOrigin === 'human' && row.origin?.kind === 'human' && row.promptSource === 'sdk' &&
    !row.isMeta && !row.isSidechain && !row.agent_id && !row.teamName && !row.parent_tool_use_id &&
    row.message?.role === 'user' && typeof row.uuid === 'string' && uuid.test(row.uuid);
}

export function activeSend(rows, id, known, desktopEcho) {
  // Never send an interrupt based only on "busy" or on a previously displayed button.
  const latest = rows.findLast(r => r.sessionId === id && r.type === 'user' && !r.isSidechain &&
    !r.isCompactSummary && !r.isVisibleInTranscriptOnly &&
    (r.turnOrigin === 'human' || r.turnOrigin === 'peer' || r.origin?.kind === 'human' || r.origin?.kind === 'peer'));
  if (desktopInput(latest, id)) return latest.uuid;
  return latest && desktopEcho(latest, id, known)?.messageId;
}

export function decision(request, command) {
  check(request?.id && request.expires > Date.now() && request.opId === command.turn);
  if (command.action === 'stop') return 'stop';
  check(command.action === 'respond' && command.requestId === request.id && typeof command.allow === 'boolean');
  return command.allow ? 'allow' : 'deny';
}

function questionCard(row) {
  const questions = row.input?.questions;
  if (!row.toolUseId || !Array.isArray(questions) || !questions.length) return;
  return questions.map(q => ({
    question: q.question, header: q.header, multiSelect: q.multiSelect === true,
    options: q.options.map(o => ({ label: o.label,
      description: [o.description, o.preview].filter(Boolean).join('\n') })),
  }));
}

export async function installControl(base, target, production = false) {
  const { marker } = target;
  const folder = path.join(base, 'controls');
  const local = path.join(marker.cwd, '.claude');
  const settings = path.join(local, 'settings.local.json');
  if (!production) check(/^\/tmp\/agentrelay-usb-[a-zA-Z0-9_-]+$/.test(base));
  if (production) check(marker.cwd !== userInfo().homedir && target.session?.project?.cwd === marker.cwd);
  const owner = await fs.lstat(base);
  check(owner.isDirectory() && owner.uid === process.getuid() && !(owner.mode & 0o077) && await fs.realpath(base) === base);
  check(await fs.realpath(marker.cwd) === marker.cwd && marker.cwd !== '/' && uuid.test(marker.sessionId));
  await fs.mkdir(folder, { mode: 0o700 });
  const file = name => path.join(folder, name);
  const { sessionId, pid, procStart, pidDomain, cwd, entrypoint } = marker;
  if (target.session) await publish(file('source.json'), { file: target.session.file });
  await publish(file('target.json'), { sessionId, pid, procStart, pidDomain, cwd, entrypoint });
  await fs.writeFile(file('hook.py'), await fs.readFile(new URL('desktop-control-hook.py', import.meta.url)),
    { mode: 0o600, flag: 'wx' });
  // Desktop can retain the registered command when its settings watcher loses the
  // workspace. Keep the path stable, but pin its target to this private worker instance.
  const entry = production ? path.join(path.dirname(base), 'desktop-hook.py') : path.join(local, 'agentrelay-desktop-lab.py');
  const quotedEntry = "'" + entry.replaceAll("'", "'\\''") + "'";
  // A Desktop process can retain this exact hook even after disconnect. A missing
  // file must exit cleanly; Python's exit 2 would block the next user prompt.
  const hook = { type: 'command', command: 'if [ -r ' + quotedEntry + ' ]; then /usr/bin/python3 -I -B ' +
    quotedEntry + ' || true; fi', timeout: 88 };
  const config = JSON.stringify({ hooks: {
    UserPromptSubmit: [{ hooks: [hook] }], Interrupt: [{ hooks: [hook] }],
    PostModelSwitch: [{ hooks: [hook] }],
    // Bash follows Desktop's policy. Only an actual native permission prompt
    // is forwarded. The synthetic image probe exists only in the USB lab.
    PreToolUse: [...(production ? [] : [{ matcher: '^Read$', hooks: [hook] }]),
      { matcher: '^AskUserQuestion$', hooks: [{ ...hook, timeout: 315 }] }],
    PermissionRequest: [{ matcher: production ? '^Bash$' : '^(Read|Bash)$', hooks: [hook] }],
  } });
  // Never replace another project's local settings. The production script lives
  // outside the repository, inside the WSL worker's private per-session directory.
  let created = false;
  try { await fs.mkdir(local, { mode: 0o700 }); created = true; }
  catch (error) { if (!production || error.code !== 'EEXIST') throw error; }
  const dir = await fs.lstat(local);
  check(dir.isDirectory() && await fs.realpath(local) === local && dir.uid === process.getuid());
  await fs.writeFile(file('active'), '', { mode: 0o600, flag: 'wx' });
  await fs.symlink(file('hook.py'), entry);
  try {
    await fs.writeFile(settings, config, { mode: 0o600, flag: 'wx' });
  } catch (error) {
    if (await fs.readlink(entry).catch(() => '') === file('hook.py')) await fs.unlink(entry);
    throw error;
  }
  const original = await fs.lstat(settings);
  const pulse = setInterval(() => {
    const now = new Date();
    void fs.utimes(file('active'), now, now).catch(() => clearInterval(pulse));
  }, 3000).unref();

  async function pending(opId) {
    if (!opId) return;
    const names = (await fs.readdir(folder)).filter(n => n.startsWith('pending-') && uuid.test(n.slice(8)));
    if (names.length !== 1) return;
    const row = await read(file(names[0])).catch(() => null);
    if (row?.opId === opId && row.expires > Date.now() && 'pending-' + row.id === names[0]) return row;
  }
  async function intact() {
    const stat = await fs.lstat(settings);
    return await fs.readlink(entry) === file('hook.py') &&
      stat.ino === original.ino && stat.dev === original.dev && stat.isFile() &&
      Date.now() - (await fs.stat(file('active'))).mtimeMs < 12000 && await fs.readFile(settings, 'utf8') === config;
  }
  async function ready() {
    return await intact() && (await fs.stat(file('loaded')).catch(() => null))?.isFile() === true;
  }
  return {
    ready,
    async rebind(next) {
      check(await intact() && next.sessionId === sessionId && next.cwd === cwd && next.entrypoint === entrypoint);
      await fs.unlink(file('loaded')).catch(e => { if (e.code !== 'ENOENT') throw e; });
      await publish(file('target.json'), { sessionId, pid: next.pid, procStart: next.procStart,
        pidDomain: next.pidDomain, cwd, entrypoint }, true);
    },
    async arm(opId, name, bytes) {
      check(await ready() && uuid.test(opId) && /^relay-[a-f0-9]{32}\.png$/.test(path.basename(name)));
      await publish(file('image.json'), { name: path.basename(name), opId, sha: sha(bytes), expires: Date.now() + 105000 }, true);
    },
    async lastSwitch() {
      const files = (await fs.readdir(folder)).filter(name => name.startsWith('model-') && uuid.test(name.slice(6)));
      const changes = await Promise.all(files.map(name => read(file(name))));
      return changes.sort((a, b) => b.time - a.time)[0]?.model;
    },
    async approvals(opId) {
      const row = await pending(opId);
      if (row?.toolName === 'AskUserQuestion') {
        const questions = questionCard(row);
        return questions ? [{ id: row.id, toolName: row.toolName, toolUseId: row.toolUseId, input: {}, questions,
          createdAt: new Date(row.created).toISOString(), expiresAt: new Date(row.expires).toISOString() }] : [];
      }
      if (row?.toolName === 'Bash' && (typeof row.input?.command !== 'string' || !row.input.command || !row.toolUseId)) return [];
      return row && ['Read','Bash'].includes(row.toolName) ? [{ id: row.id, toolName: row.toolName, input: row.input,
        ...(row.toolUseId ? { toolUseId: row.toolUseId } : {}),
        createdAt: new Date(row.expires - 75000).toISOString(), expiresAt: new Date(row.expires).toISOString() }] : [];
    },
    async respond(body) {
      const row = await pending(body.turn);
      const action = decision(row, body);
      const question = row.toolName === 'AskUserQuestion';
      if (question) {
        check(body.toolUseId === row.toolUseId);
        if (action === 'allow') check(row.input.questions.every(q => Object.hasOwn(body.answers ?? {}, q.question)));
      }
      const started = Date.now();
      const reply = file('reply-' + row.id);
      await publish(reply, { id: row.id, opId: row.opId, action,
        ...(question ? { toolUseId: row.toolUseId, ...(action === 'allow' ? { answers: body.answers } : {}) } : {}) });
      try {
        await waitFor(async () => (await read(file('taken-' + row.id)).catch(() => null))?.action === action);
      } finally {
        // Keep the single-use slot occupied without retaining a copy of the answer.
        if (question) await publish(reply, { id: row.id, closed: true }, true);
      }
      if (action === 'stop' && !question) await waitFor(async () => {
        for (const name of await fs.readdir(folder)) {
          if (name.startsWith('interrupt-') && (await read(file(name))).time >= started) return true;
        }
        return false;
      });
    },
    async interrupt(deliver, verify) {
      const text = 'AgentRelay stop ' + randomUUID().replaceAll('-', '') + '. No tools. Stop here.';
      const digest = sha(text);
      await publish(file('stop-' + digest), { expires: Date.now() + 10000 });
      await deliver(text);
      await waitFor(async () => await fs.stat(file('consumed-' + digest)).catch(() => null) && await verify());
    },
    async close() {
      clearInterval(pulse);
      await fs.unlink(file('active')).catch(() => {});
      if (await fs.realpath(local).catch(() => '') !== local) return;
      const stat = await fs.lstat(settings).catch(() => null);
      if (!stat?.isFile() || stat.dev !== original.dev || stat.ino !== original.ino ||
          await fs.readFile(settings, 'utf8') !== config) return;
      if (await fs.readlink(entry).catch(() => '') !== file('hook.py')) return;
      await fs.unlink(settings);
      await fs.unlink(entry);
      if (created) await fs.rmdir(local).catch(() => {}); // Leave any new project files alone.
    },
  };
}
