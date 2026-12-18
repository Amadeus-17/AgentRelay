import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { isSubagentMetadata, readDesktopSummaryTitle, readGlobalNativeMetadata, readNativeConversationMetadata } from './native-metadata.mjs';

const conversationId = '20000000-0000-4000-8000-00000000000a';
const projectId = '10000000-0000-4000-8000-00000000000a';
const anotherId = '20000000-0000-4000-8000-00000000000b';
const timestamp = '2026-12-02T08:57:53.754989400Z';
const denied = { wasVerified: false, createdAt: null };

function json(metadata, envelope = {}) {
  return JSON.stringify({ response: { conversationMetadata: { ...envelope, metadata } } });
}

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'deskduo-ag-native-metadata-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = path.join(root, 'approved workspace');
  const other = path.join(root, 'foreign workspace');
  await mkdir(workspace);
  await mkdir(other);
  const cli = { executable: path.join(root, 'agentapi.exe'), idleTransport: 'native' };
  return { root, workspace, other, cli, request: { conversationId, projectId, workspace } };
}

test('global metadata projects the actual configured project and workspaces without host fields', async t => {
  const f = await fixture(t);
  const projects = path.join(f.root, 'projects');
  await mkdir(projects);
  await writeFile(path.join(projects, projectId + '.json'), JSON.stringify({
    id: projectId, name: '第二个项目', permissions: { raw: 'DO_NOT_PROJECT' },
  }));
  const projected = await readGlobalNativeMetadata(f.cli, conversationId, projects, async () => json({
    projectId, workspaceUris: [pathToFileURL(f.workspace).href, pathToFileURL(f.other).href],
    createdAt: timestamp, title: '已有会话', secret: 'DO_NOT_PROJECT',
  }));
  assert.deepEqual(projected, {
    id: conversationId, createdAt: '2026-12-02T08:57:53.754Z', title: '已有会话',
    project: { id: projectId, name: '第二个项目', workspace: f.workspace, workspaces: [f.workspace, f.other] },
  });
});

test('global metadata prefers native titles and drops internal title placeholders', async t => {
  const f = await fixture(t);
  const readTitle = (outer, inner) => readGlobalNativeMetadata(f.cli, conversationId, f.root,
    async () => json({ projectId, title: inner }, { title: outer }));

  assert.equal((await readTitle(' 桌面取的标题 ', '内部后备标题')).title, '桌面取的标题');
  assert.equal((await readTitle('<USER_REQUEST>不当作标题</USER_REQUEST>', '另一个原生标题')).title, '另一个原生标题');
  assert.equal((await readTitle('(untitled)', '<USER_SETTINGS_CHANGE>不发布</USER_SETTINGS_CHANGE>')).title, undefined);
});

test('excludes subagents and battle-mode forks distinctly from transient lookup failures', async t => {
  const f = await fixture(t);
  const mainMetadata = {
    projectId, parentConversationId: '', nestingDepth: 0, subagentSpec: null, isBattleModeFork: false, title: '主会话',
  };
  assert.equal(isSubagentMetadata(mainMetadata), false);
  assert.equal(isSubagentMetadata(null), false);
  const main = await readGlobalNativeMetadata(f.cli, conversationId, f.root, async () => json(mainMetadata));
  assert.equal(main.id, conversationId);
  assert.equal(main.title, '主会话');

  const excludedCases = [
    { name: 'parentConversationId', meta: { projectId, parentConversationId: anotherId, nestingDepth: 0, subagentSpec: null } },
    { name: 'nestingDepth numeric', meta: { projectId, parentConversationId: '', nestingDepth: 1, subagentSpec: null } },
    { name: 'nestingDepth string', meta: { projectId, parentConversationId: '', nestingDepth: '2', subagentSpec: null } },
    { name: 'subagentSpec', meta: { projectId, parentConversationId: '', nestingDepth: 0, subagentSpec: { name: 'explore' } } },
    { name: 'isBattleModeFork', meta: { projectId, parentConversationId: '', nestingDepth: 0, subagentSpec: null, isBattleModeFork: true } },
  ];
  for (const scenario of excludedCases) {
    assert.equal(isSubagentMetadata(scenario.meta), true, scenario.name);
    const result = await readGlobalNativeMetadata(f.cli, conversationId, f.root, async () => json(scenario.meta));
    assert.deepEqual(result, { excluded: true }, scenario.name);
  }

  // Transient lookup failure remains null (never { excluded: true }).
  assert.equal(await readGlobalNativeMetadata(f.cli, conversationId, f.root, async () => {
    throw new Error('transient error');
  }), null);
  assert.equal(await readGlobalNativeMetadata(f.cli, conversationId, f.root, async () => 'not-json'), null);
});

test('reads the same desktop conversation and project title while a WAL writer is open', async t => {
  const f = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const filename = path.join(f.root, 'conversation_summaries.db');
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE conversation_summaries (conversation_id TEXT, project_id TEXT, title TEXT, preview TEXT);`);
    const insert = db.prepare('INSERT INTO conversation_summaries VALUES(?, ?, ?, ?)');
    insert.run(conversationId, projectId, '桌面自定义标题', 'DO_NOT_READ');
    insert.run(anotherId, null, '<USER_SETTINGS_CHANGE>内部信息</USER_SETTINGS_CHANGE>', 'DO_NOT_READ');
    const before = await Promise.all([filename, filename + '-wal'].map(file => readFile(file)));

    assert.equal(await readDesktopSummaryTitle(f.root, conversationId, projectId), '桌面自定义标题');
    assert.equal(await readDesktopSummaryTitle(f.root, conversationId, anotherId), undefined);
    assert.equal(await readDesktopSummaryTitle(f.root, anotherId, 'antigravity-unassigned'), undefined);
    assert.deepEqual(await Promise.all([filename, filename + '-wal'].map(file => readFile(file))), before);

    insert.run(conversationId, projectId, '重名记录', 'DO_NOT_READ');
    assert.equal(await readDesktopSummaryTitle(f.root, conversationId, projectId), undefined);
  } finally { db.close(); }
});

test('reads a checkpointed WAL summary using normal locks without changing the base database', async t => {
  const f = await fixture(t);
  const { DatabaseSync } = await import('node:sqlite');
  const filename = path.join(f.root, 'conversation_summaries.db');
  const db = new DatabaseSync(filename);
  try {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE conversation_summaries (conversation_id TEXT, project_id TEXT, title TEXT);`);
    db.prepare('INSERT INTO conversation_summaries VALUES(?, ?, ?)').run(conversationId, projectId, '标题仍可读取');
  } finally { db.close(); }

  const before = await readFile(filename);
  assert.equal(await readDesktopSummaryTitle(f.root, conversationId, projectId), '标题仍可读取');
  assert.deepEqual(await readFile(filename), before);
});

test('uses the native Antigravity subcommand prefix for read-only history verification', async t => {
  const f = await fixture(t);
  const cli = { executable: path.join(f.root, 'language_server.exe'), idleTransport: 'native', argsPrefix: ['agentapi'] };
  const value = await readNativeConversationMetadata(cli, f.request, async ({ program, args }) => {
    assert.equal(program, cli.executable);
    assert.deepEqual(args, ['agentapi', 'get-conversation-metadata', conversationId]);
    return json({ projectId, workspaceUris: [pathToFileURL(f.workspace).href], createdAt: timestamp });
  });
  assert.deepEqual(value, { wasVerified: true, createdAt: '2026-12-02T08:57:53.754Z' });
});

test('returns only verified creation time from the exact native envelope and workspace', async t => {
  const f = await fixture(t);
  const workspaceUri = pathToFileURL(f.workspace).href.replace(/^file:\/\/\/([A-Za-z]):/, 'file:///$1%3A');
  const result = await readNativeConversationMetadata(f.cli, {
    ...f.request, conversationId: conversationId.toUpperCase(), projectId: projectId.toUpperCase(),
  }, async command => {
    assert.deepEqual(command, { program: f.cli.executable, args: ['get-conversation-metadata', conversationId] });
    return '\ufeff' + json({
      projectId, createdAt: timestamp, workspaceUris: [workspaceUri],
      workspaces: [{ workspaceFolderAbsoluteUri: workspaceUri, gitRootAbsoluteUri: pathToFileURL(f.root).href,
        repository: { username: 'PRIVATE_HOST_DATA' }, branchName: 'PRIVATE_BRANCH' }],
      title: 'PRIVATE_NATIVE_TITLE', prompt: 'PRIVATE_NATIVE_PROMPT',
    }, { conversationId, content: 'PRIVATE_NATIVE_BODY' });
  });
  assert.deepEqual(result, { wasVerified: true, createdAt: '2026-12-02T08:57:53.754Z' });
});

test('rejects another project, conversation, workspace, or forged shape', async t => {
  const f = await fixture(t);
  const current = pathToFileURL(f.workspace).href;
  const foreign = pathToFileURL(f.other).href;
  for (const output of [
    json({ projectId: anotherId, workspaceUris: [current], createdAt: timestamp }),
    json({ projectId, workspaces: [{ workspaceFolderAbsoluteUri: foreign }], createdAt: timestamp }),
    json({ projectId, workspaceUris: [current, foreign], createdAt: timestamp }),
    json({ projectId, workspaceUris: { path: current }, createdAt: timestamp }),
    json({ projectId, workspaceUris: ['https://example.invalid/workspace'], createdAt: timestamp }),
    json({ projectId, createdAt: timestamp }, { conversationId: anotherId }),
    JSON.stringify({ metadata: { projectId, createdAt: timestamp }, workspaceUris: [current] }),
  ]) {
    assert.deepEqual(await readNativeConversationMetadata(f.cli, f.request, async () => output), denied);
  }
});

test('does not require a native workspace or valid timestamp that the App omitted', async t => {
  const f = await fixture(t);
  const result = await readNativeConversationMetadata(f.cli, f.request, async () =>
    json({ projectId, createdAt: '2026-02-30T08:57:53.754Z' }));
  assert.deepEqual(result, { wasVerified: true, createdAt: null });
});

test('rejects shell fragments, bad executables, oversized output, and process failures', async t => {
  const f = await fixture(t);
  let calls = 0;
  const unexpected = async () => { calls++; return ''; };
  assert.deepEqual(await readNativeConversationMetadata(f.cli, {
    ...f.request, conversationId: conversationId + ' & exit'
  }, unexpected), denied);
  assert.deepEqual(await readNativeConversationMetadata({
    ...f.cli, idleTransport: 'cmd', executable: path.join(f.root, 'other.cmd'),
  }, f.request, unexpected), denied);
  assert.equal(calls, 0);
  assert.deepEqual(await readNativeConversationMetadata(f.cli, f.request, async () =>
    json({ projectId, padding: 'P'.repeat(300 * 1024) })), denied);
  assert.deepEqual(await readNativeConversationMetadata(f.cli, f.request, async () => 'not json'), denied);
  assert.deepEqual(await readNativeConversationMetadata(f.cli, f.request, async () => {
    throw new Error('PRIVATE_NATIVE_ERROR');
  }), denied);
});

test('uses only fixed Windows wrapper names and the exact validated UUID', {
  skip: process.platform !== 'win32',
}, async t => {
  const f = await fixture(t);
  const wrapper = path.join(f.root, 'agentapi.cmd');
  await writeFile(wrapper,
    '@echo off\r\n' +
    'if not "%~1"=="get-conversation-metadata" exit /b 3\r\n' +
    'if not "%~2"=="' + conversationId + '" exit /b 4\r\n' +
    'if not "%~3"=="" exit /b 5\r\n' +
    'type "%~dp0fixture.json"\r\n');
  await writeFile(path.join(f.root, 'fixture.json'), json({
    projectId, createdAt: timestamp, workspaceUris: [pathToFileURL(f.workspace).href],
  }));
  assert.deepEqual(await readNativeConversationMetadata({ executable: wrapper, idleTransport: 'cmd' }, f.request),
    { wasVerified: true, createdAt: '2026-12-02T08:57:53.754Z' });
});
