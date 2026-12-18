import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverExecutable, isExecutable, linuxPath, loadConfig, saveConfig, updateConfig } from './configure.mjs';
import { checkEnvironment } from './check-wsl.mjs';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'agentrelay-claude-config-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const data = path.join(root, '数据 with spaces');
  const project = path.join(root, 'project with spaces');
  const exe = path.join(root, 'claude.exe');
  fs.mkdirSync(project); fs.writeFileSync(exe, 'synthetic executable placeholder; never executed');
  return { root, data, project, exe };
}

test('disabled first run; explicit project and executable enable without credentials or unsafe modes', t => {
  const f = fixture(t), loaded = loadConfig(f.data);
  assert.equal(loaded.value.enabled, false);
  assert.equal(loaded.value.defaultPermissionMode, 'default');
  const value = updateConfig({ ...loaded.value, futureSetting: 'preserved' }, { enabled: true, executable: f.exe, projects: [f.project] });
  saveConfig(loaded, value);
  assert.equal(loadConfig(f.data).value.futureSetting, 'preserved');
  assert.equal(loadConfig(f.data).value.projects.length, 1);
  assert.equal(updateConfig(value, { projects: [f.project] }).projects.length, 1);
  assert.throws(() => updateConfig(value, { permissionMode: 'bypassPermissions' }));
  assert.throws(() => updateConfig({ ...loaded.value, projects: [] }, { enabled: true, executable: f.exe }));
  fs.rmSync(f.exe); fs.rmdirSync(f.project);
  assert.equal(updateConfig(value, { enabled: false }).enabled, false, 'can disable after removing CLI/project');
});

test('shell wrappers, relative executable and command strings are rejected', t => {
  const f = fixture(t);
  const wrapper = path.join(f.root, 'claude.cmd'); fs.writeFileSync(wrapper, 'placeholder');
  assert.equal(isExecutable(wrapper), false);
  assert.equal(isExecutable('claude.exe'), false);
  assert.equal(isExecutable(f.exe + ' --dangerously-skip-permissions'), false);
  assert.throws(() => updateConfig(loadConfig(f.data).value, { executable: wrapper }));
});

test('concurrent local edits and malformed stored config are preserved', t => {
  const f = fixture(t), first = loadConfig(f.data), second = loadConfig(f.data);
  saveConfig(first, updateConfig(first.value, { executable: f.exe, projects: [f.project] }));
  assert.throws(() => saveConfig(second, second.value), /另一处/);
  const previous = fs.readFileSync(first.file, 'utf8');
  assert.equal(JSON.parse(previous).projects.length, 1);
  fs.writeFileSync(first.file, 'not JSON');
  assert.throws(() => loadConfig(f.data));
  assert.equal(fs.readFileSync(first.file, 'utf8'), 'not JSON');
});

test('executable discovery ignores relative PATH entries and finds an explicit absolute directory', t => {
  const f = fixture(t);
  assert.equal(discoverExecutable({ USERPROFILE: f.root, PATH: f.root }), f.exe);
  assert.equal(discoverExecutable({ USERPROFILE: f.root, PATH: '.' }), '');
  const appData = path.join(f.root, 'AppData');
  const native = path.join(appData, 'npm', 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe');
  fs.mkdirSync(path.dirname(native), { recursive: true }); fs.writeFileSync(native, 'fixture');
  assert.equal(discoverExecutable({ USERPROFILE: f.root, PATH: '', APPDATA: appData }), native);
});

test('WSL configuration preserves Linux identity, case and unknown fields without checking Windows directories', t => {
  const f = fixture(t), loaded = loadConfig(f.data);
  const value = updateConfig({ ...loaded.value, futureSetting: 7, wsl: { futureOption: true } }, {
    runtime: 'wsl', wslDistribution: 'Ubuntu-24.04', wslUser: 'alice', wslNode: '/opt/Node 24/bin/node',
    executable: '/home/alice/.local/bin/claude',
    projects: ['/home/alice/项目 with spaces/App/', '/home/alice/项目 with spaces/app'], enabled: true,
  });
  assert.equal(value.runtime, 'wsl');
  assert.equal(value.wsl.user, 'alice');
  assert.equal(value.wsl.futureOption, true);
  assert.equal(value.wsl.nodeExecutable, '/opt/Node 24/bin/node');
  assert.equal(value.projects.length, 2);
  assert.equal(updateConfig(value, { clearProjects: true }).projects.length, 0);
  assert.equal(value.proxy, 'http://127.0.0.1:7890');
  assert.throws(() => updateConfig(value, { proxy: 'http://127.0.0.1:10801' }), /代理/);
  assert.throws(() => updateConfig(value, { claudeHome: '/home/alice/other' }), /自定义/);
  assert.equal(value.projects[0].cwd, '/home/alice/项目 with spaces/App');
  saveConfig(loaded, value);
  assert.deepEqual(loadConfig(f.data).value, value);
  assert.equal(updateConfig(value, { projects: [value.projects[0].cwd] }).projects.length, 2);
  assert.equal(updateConfig(value, { enabled: false }).enabled, false);
});

test('WSL rejects missing identity, shell-style values and Windows executables; runtime switch is explicit', t => {
  const f = fixture(t), base = loadConfig(f.data).value;
  const valid = { runtime: 'wsl', wslDistribution: 'Ubuntu', wslUser: 'alice', projects: ['/home/alice/work'], enabled: true };
  assert.throws(() => updateConfig(base, { ...valid, wslUser: '' }), /用户名/);
  assert.throws(() => updateConfig(base, { ...valid, wslDistribution: '--distribution' }), /发行版/);
  assert.throws(() => updateConfig(base, { ...valid, wslUser: 'alice; whoami' }), /用户名/);
  assert.throws(() => updateConfig(base, { ...valid, executable: 'claude --resume x' }));
  assert.throws(() => updateConfig(base, { ...valid, executable: '/mnt/c/claude.exe' }));
  assert.throws(() => updateConfig(base, { ...valid, wslNode: '/mnt/c/node.exe' }));
  for (const invalid of ['~/project', 'C:\\work', '\\\\wsl.localhost\\Ubuntu\\home', '/home/alice/../other', '/home/./work', '/home/a\nrun', '/home/a\\b'])
    assert.throws(() => linuxPath(invalid), invalid);
  assert.equal(linuxPath('/'), '/');
  const native = updateConfig(base, { projects: [f.project], executable: f.exe, enabled: true });
  assert.throws(() => updateConfig(native, valid), 'Windows CLI path cannot leak into WSL');
  const switched = updateConfig(native, { ...valid, clearProjects: true, executable: '' });
  assert.equal(switched.projects.length, 1);
  assert.equal(switched.executable, undefined);
  assert.throws(() => updateConfig(base, { wslUser: 'alice' }), /runtime wsl/);
});

test('environment check only requests status and closes its own manager, never sends a model message', async t => {
  const f = fixture(t), loaded = loadConfig(f.data);
  saveConfig(loaded, updateConfig(loaded.value, { runtime: 'wsl', wslDistribution: 'Ubuntu', wslUser: 'alice',
    enabled: true, projects: ['/home/alice/project'] }));
  const calls = [];
  const result = await checkEnvironment(f.data, async directory => {
    assert.equal(directory, f.data);
    return { status: async () => { calls.push('status'); return { provider: 'claude', status: 'ready' }; },
      close: async () => { calls.push('close'); }, send: () => { throw Error('diagnostics reached message channel'); } };
  });
  assert.deepEqual(calls, ['status', 'close']);
  assert.equal(result.modelCalled, false);
  assert.equal(result.status, 'ready');
  const failureCalls = [];
  await assert.rejects(checkEnvironment(f.data, async () => ({ status: async () => { throw Error('node missing'); },
    close: async () => { failureCalls.push('close'); } })), /node missing/);
  assert.deepEqual(failureCalls, ['close']);
});
