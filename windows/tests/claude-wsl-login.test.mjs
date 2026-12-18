import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';

test('tray login delegates to the entry that checks network readiness before auth', () => {
  const tray = fs.readFileSync(new URL('../ClaudeTray.cs', import.meta.url), 'utf8');
  const entry = fs.readFileSync(new URL('../../gateway/src/server/providers/claude/login.ts', import.meta.url), 'utf8');
  assert.match(tray, /Path\.Combine\(folder, "gateway", "dist-server", "server", "providers", "claude", "login\.js"\)/);
  assert.doesNotMatch(tray, /"auth login"|WslLoginProgram/);
  assert.ok(entry.indexOf('await checkClaudeNetwork(config, command.command)') < entry.indexOf("'auth', 'login'"));
});

test('a PID namespace carries stdio interrupts and exits the wrapper on release',
  { skip: process.platform !== 'linux' || !fs.existsSync('/usr/bin/bwrap') }, async () => {
    const fixture = `import readline from 'node:readline';
const lines=readline.createInterface({input:process.stdin});
console.log(JSON.stringify({inner:process.pid}));
lines.on('line',line=>console.log(JSON.stringify({interrupt:JSON.parse(line).type==='interrupt'})));
lines.on('close',()=>process.exit(0));`;
    const child = spawn('/usr/bin/bwrap', ['--unshare-net', '--unshare-pid', '--die-with-parent', '--dev-bind', '/', '/',
      '--proc', '/proc', '--', process.execPath, '--input-type=module', '-e', fixture], { stdio: ['pipe', 'pipe', 'ignore'] });
    const exit = once(child, 'close');
    try {
      const [init] = await once(child.stdout, 'data', { signal: AbortSignal.timeout(5000) });
      assert.notEqual(JSON.parse(init.toString()).inner, child.pid);
      const reply = once(child.stdout, 'data', { signal: AbortSignal.timeout(3000) });
      child.stdin.write('{"type":"interrupt"}\n');
      const [stopped] = await reply;
      assert.equal(JSON.parse(stopped.toString()).interrupt, true);
      child.stdin.end();
      const [code] = await exit;
      assert.equal(code, 0);
    } finally { if (child.exitCode === null) child.kill(); }
  });
