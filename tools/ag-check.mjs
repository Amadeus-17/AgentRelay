import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// P1 preflight. Exit 1 means identity failed and exit 2 means mandatory capabilities remain open.
const project = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const stages = {};
const evidence = {
  stages,
  requiredCapabilities: { paginatedHistory: '未验证', sameSessionIdleSend: '未验证' },
};

const powershell = String.raw`
$ErrorActionPreference = 'Stop'
$processes = @(Get-CimInstance Win32_Process -Filter "Name='Antigravity.exe' OR Name='language_server.exe'" | Select-Object ProcessId,ParentProcessId,ExecutablePath,CreationDate,@{n='DebugFlag';e={ $_.CommandLine -match '(?:^|\s)--remote-debugging-port(?:=|\s)' -and $_.CommandLine -notmatch '(?:^|\s)--type(?:=|\s)' }})
$listeners = @(Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess)
[pscustomobject]@{ Processes=$processes; Listeners=$listeners } | ConvertTo-Json -Depth 4 -Compress
`;

function assertPassed(check, condition) {
  stages[check] = Boolean(condition);
  if (!condition) throw new Error(check);
}

function windowsSnapshot() {
  return JSON.parse(execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(powershell, 'utf16le').toString('base64'),
  ], { encoding: 'utf8', timeout: 14_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }));
}

function isExpectedProcess(process, executable) {
  return typeof process?.ExecutablePath === 'string'
    && path.normalize(process.ExecutablePath).toLowerCase() === executable.toLowerCase();
}

function localOwner(snapshot, port) {
  const listeners = snapshot.Listeners.filter(listener => listener.LocalPort === port);
  if (listeners.length === 0 || listeners.some(row => row.LocalAddress !== '127.0.0.1'
    && row.LocalAddress !== '::1' && row.LocalAddress !== '::ffff:127.0.0.1')) return null;
  const ipv4 = listeners.filter(listener => listener.LocalAddress === '127.0.0.1');
  if (ipv4.length !== 1 || listeners.some(row => row.OwningProcess !== ipv4[0].OwningProcess)) return null;
  return snapshot.Processes.find(process => process.ProcessId === ipv4[0].OwningProcess);
}

function sameProcess(a, b) {
  return Boolean(a && b && a.ProcessId === b.ProcessId && a.CreationDate === b.CreationDate);
}

function discoverPages(targets) {
  const matches = [];
  for (const target of targets) {
    if (target?.type !== 'page' || typeof target.url !== 'string') continue;
    let url;
    try { url = new URL(target.url); } catch { continue; }
    if (url.protocol === 'https:' && url.hostname === '127.0.0.1' && url.port
      && !url.username && !url.password
      && /^\/(?:c\/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})?$/i.test(url.pathname)) {
      matches.push({ url, debuggerUrl: target.webSocketDebuggerUrl });
    }
  }
  return matches;
}

async function targetList(debugPort) {
  const response = await fetch('http://127.0.0.1:' + debugPort + '/json/list', {
    redirect: 'error', signal: AbortSignal.timeout(4500),
  });
  if (!response.ok || !response.body) return [];
  const reader = response.body.getReader();
  const chunks = [];
  let received = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      received += value.length;
      if (received > 262_144) return [];
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
  }
  const targets = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  return Array.isArray(targets) ? targets : [];
}

async function hashFile(file) {
  const digest = createHash('sha256');
  for await (const bytes of createReadStream(file)) digest.update(bytes);
  return digest.digest('hex');
}

function readDesktopView(page, debugPort) {
  let endpoint;
  try { endpoint = new URL(page.debuggerUrl); } catch { return Promise.resolve(null); }
  if (endpoint.protocol !== 'ws:' || endpoint.hostname !== '127.0.0.1'
    || Number(endpoint.port) !== debugPort || endpoint.username || endpoint.password
    || endpoint.search || endpoint.hash || !/^\/devtools\/page\/[a-z0-9-]+$/i.test(endpoint.pathname)) {
    return Promise.resolve(null);
  }
  const viewSummary = (() => {
    const id = /^\/c\/([0-9a-f-]{36})$/i.exec(location.pathname)?.[1];
    if (!id) return { selectedConversation: false };
    const pane = [...document.querySelectorAll('[data-quotable-pane-cascade-id]')]
      .find(element => element.getAttribute('data-quotable-pane-cascade-id') === id);
    if (!pane) return { selectedConversation: false };
    const visible = element => element.getClientRects().length > 0;
    return {
      selectedConversation: true,
      displayedUserMessage: [...pane.querySelectorAll('[data-testid="user-message-content"]')].some(visible),
      displayedReplyParagraph: [...pane.querySelectorAll('[data-testid="agent-response"] p')]
        .some(paragraph => visible(paragraph) && /\S/.test(paragraph.textContent)),
      olderMessagesControl: Boolean(pane.querySelector('[data-testid="load-older-messages-button"]')),
    };
  }).toString();

  return new Promise(resolve => {
    const socket = new WebSocket(endpoint);
    let finished = false;
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.close();
      resolve(result);
    };
    const timer = setTimeout(() => finish(null), 4500);
    socket.addEventListener('open', () => socket.send(JSON.stringify({
      id: 1,
      method: 'Runtime.evaluate',
      params: {
        expression: 'location.origin === ' + JSON.stringify(page.url.origin) + ' ? (' + viewSummary + ')() : null',
        returnByValue: true,
      },
    })), { once: true });
    socket.addEventListener('message', ({ data }) => {
      if (typeof data !== 'string' || data.length > 8192) return finish(null);
      try {
        const reply = JSON.parse(data);
        if (reply.id === 1) finish(reply.result?.result?.value ?? null);
      } catch { finish(null); }
    });
    socket.addEventListener('error', () => finish(null), { once: true });
    socket.addEventListener('close', () => finish(null), { once: true });
  });
}

async function main() {
  assertPassed('windowsEnvironment', process.platform === 'win32' && process.env.LOCALAPPDATA && process.env.APPDATA);
  const root = path.join(process.env.LOCALAPPDATA, 'Programs', 'Antigravity');
  const files = {
    'Antigravity.exe': path.join(root, 'Antigravity.exe'),
    'resources/bin/language_server.exe': path.join(root, 'resources', 'bin', 'language_server.exe'),
    'resources/app.asar': path.join(root, 'resources', 'app.asar'),
  };
  const guiFile = files['Antigravity.exe'];
  const backendFile = files['resources/bin/language_server.exe'];
  const actualPaths = await Promise.all(Object.values(files).map(file => realpath(file).catch(() => '')));
  assertPassed('installationPaths', Object.values(files).every((file, index) => (
    actualPaths[index].toLowerCase() === file.toLowerCase()
  )));

  const portSource = path.join(process.env.APPDATA, 'Antigravity', 'DevToolsActivePort');
  const portLine = (await readFile(portSource, 'utf8').catch(() => '')).split(/\r?\n/, 1)[0].trim();
  const debugPort = Number(portLine);
  assertPassed('debugPortRecord', /^\d{1,5}$/.test(portLine) && debugPort > 0 && debugPort <= 65_535);
  const snapshot = windowsSnapshot();
  const gui = localOwner(snapshot, debugPort);
  assertPassed('debugListenerOwner', isExpectedProcess(gui, guiFile) && gui.DebugFlag);
  const pages = discoverPages(await targetList(debugPort));
  assertPassed('singleDesktopPage', pages.length === 1);
  const [page] = pages;
  const backendPort = Number(page.url.port);
  const backend = localOwner(snapshot, backendPort);
  assertPassed('backendListenerOwner', isExpectedProcess(backend, backendFile));
  assertPassed('backendParent', backend.ParentProcessId === gui.ProcessId);

  const hashes = Object.fromEntries(await Promise.all(Object.entries(files).map(async ([name, file]) => [name, await hashFile(file)])));
  const later = windowsSnapshot();
  assertPassed('ownersStableAfterHashing', sameProcess(gui, localOwner(later, debugPort))
    && sameProcess(backend, localOwner(later, backendPort)));
  evidence.hashFields = Object.keys(hashes);
  evidence.identityPassed = true;
  const view = await readDesktopView(page, debugPort).catch(() => null);
  if (view) {
    evidence.desktopView = Object.fromEntries([
      'selectedConversation', 'displayedUserMessage', 'displayedReplyParagraph', 'olderMessagesControl',
    ].map(field => [field, view[field] === true]));
  }
}

try {
  await main();
} catch {
  evidence.identityPassed = false;
  process.exitCode = 1;
}
evidence.p1Passed = evidence.identityPassed
  && Object.values(evidence.requiredCapabilities).every(status => status === '通过');
if (evidence.identityPassed && !evidence.p1Passed) process.exitCode = 2;
console.log(JSON.stringify(evidence, null, 2));
