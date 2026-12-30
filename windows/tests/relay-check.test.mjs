import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import tls from 'node:tls';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';

import {
  probeRelay,
  serverStore,
  validateRelayHost,
  validatePort,
  validateFingerprint,
  validateGatewayId,
  validateGatewaySecret,
  normalize,
} from '../RelayCheck.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const RELAY_SERVER = resolve(HERE, '../../relay/server.py');
const SAMPLE_GID = '0123456789abcdef0123456789abcdef';
const SAMPLE_FP = 'abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789';
const SAMPLE_SECRET = 'UnitTestSecret_Base64Url_0123456789abcdef01';

function initAndStartRelayServer({ bind = '127.0.0.1' } = {}) {
  const srvDir = mkdtempSync(join(tmpdir(), 'ar-relay-srv-'));
  const enrollPath = join(srvDir, 'enroll.json');
  const initRes = spawnSync(
    'python',
    ['-B', RELAY_SERVER, '--init-config', srvDir, '--bind', bind, '--port', '0', '--out-enrollment', enrollPath],
    { encoding: 'utf8', windowsHide: true },
  );
  if (initRes.status !== 0) {
    rmSync(srvDir, { recursive: true, force: true });
    throw new Error(`server.py --init-config failed (${initRes.status}): ${initRes.stderr} ${initRes.stdout}`);
  }
  const enrollment = JSON.parse(readFileSync(enrollPath, 'utf8'));
  const configPath = join(srvDir, 'config.json');
  const certPem = readFileSync(join(srvDir, 'server-cert.pem'), 'utf8');
  const keyPem = readFileSync(join(srvDir, 'server-key.pem'), 'utf8');

  const child = spawn('python', ['-B', '-u', RELAY_SERVER, '--config', configPath, '--port', '0'], {
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });
  const rl = createInterface({ input: child.stdout });
  const ready = new Promise((res, rej) => {
    const t = setTimeout(() => rej(new Error(`server.py startup timeout: ${stderr}`)), 10000);
    rl.once('line', (line) => {
      clearTimeout(t);
      const m = /^LISTEN (\S+) (\d+) ([0-9a-f]{64})$/.exec(line.trim());
      if (!m) {
        rej(new Error(`Unexpected server.py LISTEN line: ${line} ${stderr}`));
        return;
      }
      res({
        bind: m[1],
        port: Number(m[2]),
        fingerprint: m[3],
        gatewayId: enrollment.gatewayId,
        gatewaySecret: enrollment.gatewaySecret,
        certPem,
        keyPem,
      });
    });
    child.once('error', (err) => {
      clearTimeout(t);
      rej(err);
    });
  });

  return {
    ready,
    stop() {
      rl.close();
      if (child.exitCode == null) child.kill();
      rmSync(srvDir, { recursive: true, force: true });
    },
  };
}

function getUnusedLoopbackPort(host = '127.0.0.1') {
  return new Promise((res, rej) => {
    const srv = net.createServer();
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr.port;
      srv.close(() => res(port));
    });
    srv.on('error', rej);
  });
}

test('validateRelayHost and normalize accept domain + unicast IPv4/IPv6 and reject loopback by default, link-local, v4-mapped, port 22, bad hex/secrets', async () => {
  const prevAllowLoopback = process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY;
  delete process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY;
  try {
    assert.deepEqual(validateRelayHost('Relay.Example.COM'), {
      kind: 'domain',
      family: 0,
      canonical: 'relay.example.com',
    });
    assert.deepEqual(validateRelayHost('198.51.100.24'), { kind: 'ipv4', family: 4, canonical: '198.51.100.24' });
    assert.deepEqual(validateRelayHost('2001:db8::1'), { kind: 'ipv6', family: 6, canonical: '2001:db8::1' });
    assert.equal(validatePort(443), 443);
    assert.equal(validateFingerprint(SAMPLE_FP.toUpperCase()), SAMPLE_FP);
    assert.equal(validateGatewayId(SAMPLE_GID.toUpperCase()), SAMPLE_GID);
    assert.equal(validateGatewaySecret(SAMPLE_SECRET), SAMPLE_SECRET);

    assert.deepEqual(
      normalize({
        name: '测试节点',
        host: 'Relay.Example.COM',
        port: 443,
        fingerprint: SAMPLE_FP.toUpperCase(),
        gatewayId: SAMPLE_GID.toUpperCase(),
        gatewaySecret: SAMPLE_SECRET,
      }),
      {
        name: '测试节点',
        host: 'relay.example.com',
        port: 443,
        fingerprint: SAMPLE_FP,
        gatewayId: SAMPLE_GID,
        gatewaySecret: SAMPLE_SECRET,
      },
    );

    const alwaysRejected = [
      '',
      '   ',
      'localhost',
      '0.0.0.0',
      '0.1.2.3',
      '169.254.4.3',
      '224.0.0.1',
      '240.0.0.1',
      '255.255.255.255',
      '::',
      'fe80::1',
      'febf::1',
      'ff02::1',
      '::ffff:127.0.0.1',
      '::ffff:192.0.2.1',
      '::ffff:c000:201',
      'fe80::1%eth0',
      '127.0.0.1/32',
      'http://127.0.0.1',
      'https://relay.example.com',
      'relay.example.com/ws',
      'relay example.com',
      'relay.example.com:443',
      '[2001:db8::1]',
      '010.0.0.1',
      '-bad.example.com',
      'relay.123',
    ];

    // Default (allowLoopback: false) rejects loopback as well as all alwaysRejected hosts
    for (const badHost of [...alwaysRejected, '127.0.0.1', '127.255.255.254', '::1', '0:0:0:0:0:0:0:1']) {
      assert.throws(() => validateRelayHost(badHost), `Expected default rejection for ${badHost}`);
      assert.throws(
        () => validateRelayHost(badHost, { allowLoopback: false }),
        `Expected explicit allowLoopback:false rejection for ${badHost}`,
      );
    }

    // Explicit allowLoopback: true allows 127.0.0.0/8 and ::1, but still rejects alwaysRejected hosts
    assert.deepEqual(validateRelayHost('127.0.0.1', { allowLoopback: true }), {
      kind: 'ipv4',
      family: 4,
      canonical: '127.0.0.1',
    });
    assert.deepEqual(validateRelayHost('0:0:0:0:0:0:0:1', { allowLoopback: true }), {
      kind: 'ipv6',
      family: 6,
      canonical: '::1',
    });
    for (const badHost of alwaysRejected) {
      assert.throws(
        () => validateRelayHost(badHost, { allowLoopback: true }),
        `Expected rejection even with allowLoopback:true for ${badHost}`,
      );
    }

    // Env var AGENTRELAY_ALLOW_LOOPBACK_RELAY=1 enables loopback unless explicitly disabled
    process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY = '1';
    assert.deepEqual(validateRelayHost('127.0.0.1'), { kind: 'ipv4', family: 4, canonical: '127.0.0.1' });
    assert.deepEqual(validateRelayHost('::1'), { kind: 'ipv6', family: 6, canonical: '::1' });
    assert.throws(() => validateRelayHost('127.0.0.1', { allowLoopback: false }));
    assert.throws(() => validateRelayHost('::1', { allowLoopback: false }));
    delete process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY;

    assert.throws(
      () =>
        normalize(
          {
            name: 'SSH 端口',
            host: '127.0.0.1',
            port: 22,
            fingerprint: SAMPLE_FP,
            gatewayId: SAMPLE_GID,
            gatewaySecret: SAMPLE_SECRET,
          },
          { allowLoopback: true },
        ),
      /22/,
    );
    assert.throws(() => validateFingerprint('short-hex'));
    assert.throws(() => validateGatewayId('short-gid'));
    assert.throws(() => validateGatewaySecret('too-short'));
    assert.throws(() => validateGatewaySecret('bad secret with spaces 0123456789abcdef'));

    const dir = mkdtempSync(join(tmpdir(), 'ar-relay-unit-'));
    try {
      const store = serverStore(dir);
      const rejectedLoopback = await store({
        action: 'save',
        name: 'LoopbackDefault',
        host: '127.0.0.1',
        port: 443,
        fingerprint: SAMPLE_FP,
        gatewayId: SAMPLE_GID,
        gatewaySecret: SAMPLE_SECRET,
      });
      assert.equal(rejectedLoopback.ok, false);
      assert.equal(rejectedLoopback.code, 'invalid_host');

      const rejectedExtra = await store({
        action: 'save',
        name: 'A',
        host: 'relay.example.com',
        port: 443,
        fingerprint: SAMPLE_FP,
        gatewayId: SAMPLE_GID,
        gatewaySecret: SAMPLE_SECRET,
        user: 'ops',
      });
      assert.equal(rejectedExtra.ok, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    if (prevAllowLoopback === undefined) {
      delete process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY;
    } else {
      process.env.AGENTRELAY_ALLOW_LOOPBACK_RELAY = prevAllowLoopback;
    }
  }
});

test('real work/relay/server.py E2E: save, never expose secret, toggle, AR-RELAY/1 outer-TLS verify + PING/PONG, reject bad pin/secret, preserve unreachable node, remove', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ar-relay-e2e-'));
  const srv = initAndStartRelayServer({ bind: '127.0.0.1' });
  try {
    const { port, fingerprint, gatewayId, gatewaySecret } = await srv.ready;

    // 1. Save via store1 (allowLoopback: true for local test) and verify gatewaySecret is NEVER returned
    const store1 = serverStore(dir, { timeoutMs: 5000, allowLoopback: true });
    const saved = await store1({
      action: 'save',
      name: '本机AR1中继',
      host: '127.0.0.1',
      port,
      fingerprint,
      gatewayId,
      gatewaySecret,
    });
    assert.equal(saved.ok, true, saved.error);
    assert.equal(saved.relayNodes.length, 1);
    const id = saved.relayNodes[0].id;
    assert.equal(saved.relayNodes[0].hasSecret, true);
    assert.equal('gatewaySecret' in saved.relayNodes[0], false);
    assert.equal(JSON.stringify(saved).includes(gatewaySecret), false);

    // 2. Reload in brand-new store instance -> list never leaks secret
    const store2 = serverStore(dir, { timeoutMs: 5000, allowLoopback: true });
    const listed = await store2({ action: 'list' });
    assert.equal(listed.ok, true);
    assert.equal(listed.relayNodes.length, 1);
    assert.equal(listed.relayNodes[0].id, id);
    assert.equal(listed.relayNodes[0].hasSecret, true);
    assert.equal('gatewaySecret' in listed.relayNodes[0], false);
    assert.equal(JSON.stringify(listed).includes(gatewaySecret), false);

    // 2b. In-place edit without gatewaySecret preserves existing secret
    const edited = await store2({
      action: 'save',
      id,
      name: '本机AR1中继-已更名',
      host: '127.0.0.1',
      port,
      fingerprint,
      gatewayId,
    });
    assert.equal(edited.ok, true, edited.error);
    assert.equal(edited.relayNodes.length, 1);
    assert.equal(edited.relayNodes[0].id, id);
    assert.equal(edited.relayNodes[0].name, '本机AR1中继-已更名');
    assert.equal(edited.relayNodes[0].hasSecret, true);

    // 3. Toggle enabled off and back on
    const toggledOff = await store2({ action: 'toggle', id, enabled: false });
    assert.equal(toggledOff.ok, true);
    assert.equal(toggledOff.relayNodes[0].enabled, false);
    const toggledOn = await store2({ action: 'toggle', id, enabled: true });
    assert.equal(toggledOn.ok, true);
    assert.equal(toggledOn.relayNodes[0].enabled, true);

    // 4. Real AR-RELAY/1 outer-TLS + pin + NONCE + CONTROL + PING/PONG verification!
    const verified = await store2({ action: 'verify', id });
    assert.equal(verified.ok, true, verified.error);
    assert.equal(verified.result.protocol, 'AR-RELAY/1');
    assert.equal(verified.result.outerTlsVerified, true);
    assert.equal(verified.result.controlAuthenticated, true);
    assert.equal(verified.result.pongMatched, true);
    assert.equal(typeof verified.result.elapsedMs, 'number');
    assert.ok(verified.result.elapsedMs >= 0);

    // 5. Reload persists lastVerifiedAt & lastVerifyRttMs
    const store3 = serverStore(dir, { timeoutMs: 5000, allowLoopback: true });
    const reloaded = await store3({ action: 'list' });
    assert.equal(reloaded.ok, true);
    assert.equal(reloaded.relayNodes[0].lastVerifyRttMs, verified.result.elapsedMs);
    assert.equal(reloaded.relayNodes[0].lastVerifiedAt, verified.result.checkedAt);

    // 6. Reject wrong outer TLS fingerprint cleanly
    const wrongFp = (fingerprint[0] === '0' ? '1' : '0') + fingerprint.slice(1);
    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port, fingerprint: wrongFp, gatewayId, gatewaySecret, timeoutMs: 4000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'fingerprint_mismatch');
        return true;
      },
    );

    // 7. Reject wrong gatewaySecret cleanly (AR1 ERR unauthorized)
    const wrongSecret = (gatewaySecret[0] === 'A' ? 'B' : 'A') + gatewaySecret.slice(1);
    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port, fingerprint, gatewayId, gatewaySecret: wrongSecret, timeoutMs: 4000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'unauthorized');
        return true;
      },
    );

    // 7b. Reject DNS rebinding to loopback when allowLoopback is false
    await assert.rejects(
      () =>
        probeRelay({
          host: 'rebind.example.com',
          port,
          fingerprint,
          gatewayId,
          gatewaySecret,
          timeoutMs: 4000,
          allowLoopback: false,
          lookup: (_host, opts, cb) => {
            if (typeof opts === 'function') {
              opts(null, '127.0.0.1', 4);
              return;
            }
            if (opts && opts.all) {
              cb(null, [{ address: '127.0.0.1', family: 4 }]);
              return;
            }
            cb(null, '127.0.0.1', 4);
          },
        }),
      (err) => {
        assert.equal(err.code, 'disallowed_remote_ip');
        return true;
      },
    );

    // 8. Save unreachable closed-port node -> verify fails -> node preserved for retry with lastError!
    const closedPort = await getUnusedLoopbackPort('127.0.0.1');
    const savedBad = await store3({
      action: 'save',
      name: '未监听节点',
      host: '127.0.0.1',
      port: closedPort,
      fingerprint,
      gatewayId,
      gatewaySecret,
    });
    assert.equal(savedBad.ok, true);
    const badId = savedBad.relayNodes.find((x) => x.name === '未监听节点').id;
    const badVerify = await store3({ action: 'verify', id: badId });
    assert.equal(badVerify.ok, false);
    assert.equal(badVerify.code, 'ECONNREFUSED');
    assert.equal(badVerify.relayNodes.length, 2);
    assert.ok(badVerify.relayNodes.find((x) => x.id === badId).lastError);

    // 9. Remove both nodes
    const rem1 = await store3({ action: 'remove', id });
    assert.equal(rem1.ok, true);
    assert.equal(rem1.relayNodes.length, 1);
    const rem2 = await store3({ action: 'remove', id: badId });
    assert.equal(rem2.ok, true);
    assert.equal(rem2.relayNodes.length, 0);
  } finally {
    srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects plaintext SSH/HTTP, silent timeout, and deceptive mock outer TLS servers', async () => {
  const srv = initAndStartRelayServer({ bind: '127.0.0.1' });
  const { fingerprint, gatewayId, gatewaySecret, certPem, keyPem } = await srv.ready;
  // Stop real server once we have a valid ECDSA cert/key pair + fingerprint for mock TLS rejection tests
  srv.stop();

  const fakeSsh = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.write('SSH-2.0-OpenSSH_9.6p1 Ubuntu-3ubuntu13\r\n');
  });
  await new Promise((res) => fakeSsh.listen(0, '127.0.0.1', res));

  const fakeHttp = net.createServer((sock) => {
    sock.on('error', () => {});
    sock.write('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nOK');
  });
  await new Promise((res) => fakeHttp.listen(0, '127.0.0.1', res));

  const silent = net.createServer((sock) => {
    sock.on('error', () => {});
  });
  await new Promise((res) => silent.listen(0, '127.0.0.1', res));

  // Mock outer TLS server with valid cert/pin that sends garbage instead of AR1 NONCE
  const badNonceTls = tls.createServer(
    { cert: certPem, key: keyPem, minVersion: 'TLSv1.2', ALPNProtocols: ['agentrelay-relay/1'] },
    (sock) => {
      sock.on('error', () => {});
      sock.write('HELLO NOT AR1\n');
    },
  );
  await new Promise((res) => badNonceTls.listen(0, '127.0.0.1', res));

  // Mock outer TLS server that completes CONTROL but returns wrong PONG timestamp
  const badPongTls = tls.createServer(
    { cert: certPem, key: keyPem, minVersion: 'TLSv1.2', ALPNProtocols: ['agentrelay-relay/1'] },
    (sock) => {
      sock.on('error', () => {});
      sock.write(`AR1 NONCE ${'a'.repeat(64)}\n`);
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('ascii');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith('AR1 CONTROL ')) {
            sock.write('AR1 OK CONTROL\n');
          } else if (line.startsWith('PING ')) {
            sock.write('PONG 0\n');
          }
        }
      });
    },
  );
  await new Promise((res) => badPongTls.listen(0, '127.0.0.1', res));

  // Mock outer TLS server with NO ALPN negotiated (allowed when pin + HMAC match)
  const noAlpnTls = tls.createServer(
    { cert: certPem, key: keyPem, minVersion: 'TLSv1.2' },
    (sock) => {
      sock.on('error', () => {});
      sock.write(`AR1 NONCE ${'b'.repeat(64)}\n`);
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('ascii');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl);
          buf = buf.slice(nl + 1);
          if (line.startsWith('AR1 CONTROL ')) {
            sock.write('AR1 OK CONTROL\n');
          } else if (line.startsWith('PING ')) {
            sock.write(`PONG ${line.slice(5)}\n`);
          }
        }
      });
    },
  );
  await new Promise((res) => noAlpnTls.listen(0, '127.0.0.1', res));

  // Mock outer TLS server negotiating a mismatched ALPN protocol (must be rejected)
  const wrongAlpnTls = tls.createServer(
    {
      cert: certPem,
      key: keyPem,
      minVersion: 'TLSv1.2',
      ALPNProtocols: ['http/1.1'],
    },
    (sock) => {
      sock.on('error', () => {});
    },
  );
  await new Promise((res) => wrongAlpnTls.listen(0, '127.0.0.1', res));

  try {
    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port: fakeSsh.address().port, fingerprint, gatewayId, gatewaySecret, timeoutMs: 2000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'tls_handshake_failed');
        return true;
      },
    );

    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port: fakeHttp.address().port, fingerprint, gatewayId, gatewaySecret, timeoutMs: 2000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'tls_handshake_failed');
        return true;
      },
    );

    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port: silent.address().port, fingerprint, gatewayId, gatewaySecret, timeoutMs: 700, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'ETIMEDOUT');
        return true;
      },
    );

    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port: badNonceTls.address().port, fingerprint, gatewayId, gatewaySecret, timeoutMs: 2000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'protocol_unexpected_nonce');
        return true;
      },
    );

    await assert.rejects(
      () => probeRelay({ host: '127.0.0.1', port: badPongTls.address().port, fingerprint, gatewayId, gatewaySecret, timeoutMs: 2000, allowLoopback: true }),
      (err) => {
        assert.equal(err.code, 'protocol_pong_mismatch');
        return true;
      },
    );

    // 3-state ALPN check: empty ALPN allowed with valid pin+HMAC, mismatched ALPN rejected
    const noAlpnRes = await probeRelay({
      host: '127.0.0.1',
      port: noAlpnTls.address().port,
      fingerprint,
      gatewayId,
      gatewaySecret,
      timeoutMs: 2000,
      allowLoopback: true,
    });
    assert.equal(noAlpnRes.ok, true);

    await assert.rejects(
      () =>
        probeRelay({
          host: '127.0.0.1',
          port: wrongAlpnTls.address().port,
          fingerprint,
          gatewayId,
          gatewaySecret,
          timeoutMs: 2000,
          allowLoopback: true,
        }),
      (err) => {
        assert.equal(err.code, 'alpn_mismatch');
        return true;
      },
    );
  } finally {
    fakeSsh.close();
    fakeHttp.close();
    silent.close();
    badNonceTls.close();
    badPongTls.close();
    noAlpnTls.close();
    wrongAlpnTls.close();
  }
});

test('CLI stdin/stdout E2E against real work/relay/server.py and refuses overwriting corrupt/legacy JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ar-relay-cli-'));
  const srv = initAndStartRelayServer({ bind: '127.0.0.1' });
  const script = resolve(HERE, '../RelayCheck.mjs');
  const runCli = (payload, { withBom = false, allowLoopback = true } = {}) =>
    new Promise((res, rej) => {
      const env = { ...process.env };
      if (allowLoopback) {
        env.AGENTRELAY_ALLOW_LOOPBACK_RELAY = '1';
      } else {
        delete env.AGENTRELAY_ALLOW_LOOPBACK_RELAY;
      }
      const child = spawn(process.execPath, [script, dir], {
        windowsHide: true,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let out = '';
      let err = '';
      child.stdout.on('data', (d) => (out += d.toString()));
      child.stderr.on('data', (d) => (err += d.toString()));
      child.once('close', (code) => {
        if (code !== 0) rej(new Error(`CLI exit ${code}: ${err}`));
        else res({ raw: out, json: JSON.parse(out) });
      });
      const body = Buffer.from(JSON.stringify(payload), 'utf8');
      child.stdin.end(withBom ? Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), body]) : body);
    });

  try {
    const { port, fingerprint, gatewayId, gatewaySecret } = await srv.ready;

    // Default CLI without AGENTRELAY_ALLOW_LOOPBACK_RELAY=1 must reject 127.0.0.1
    const rejectedLoopbackCli = await runCli(
      {
        action: 'save',
        name: 'CLI默认拒绝回环',
        host: '127.0.0.1',
        port,
        fingerprint,
        gatewayId,
        gatewaySecret,
      },
      { allowLoopback: false },
    );
    assert.equal(rejectedLoopbackCli.json.ok, false);
    assert.equal(rejectedLoopbackCli.json.code, 'invalid_host');

    const saveOut = await runCli({
      action: 'save',
      name: 'CLI中继',
      host: '127.0.0.1',
      port,
      fingerprint,
      gatewayId,
      gatewaySecret,
    });
    assert.equal(saveOut.json.ok, true);
    assert.equal(saveOut.raw.includes(gatewaySecret), false);
    const id = saveOut.json.relayNodes[0].id;

    // Leading UTF-8 BOM tolerance
    const listBom = await runCli({ action: 'list' }, { withBom: true });
    assert.equal(listBom.json.ok, true);
    assert.equal(listBom.json.relayNodes.length, 1);
    assert.equal(listBom.raw.includes(gatewaySecret), false);

    const verifyOut = await runCli({ action: 'verify', id });
    assert.equal(verifyOut.json.ok, true, verifyOut.json.error);
    assert.equal(verifyOut.json.result.outerTlsVerified, true);
    assert.equal(verifyOut.json.result.controlAuthenticated, true);
    assert.equal(verifyOut.json.result.pongMatched, true);
    assert.equal(verifyOut.raw.includes(gatewaySecret), false);

    const remOut = await runCli({ action: 'remove', id });
    assert.equal(remOut.json.ok, true);
    assert.equal(remOut.json.relayNodes.length, 0);

    // Corrupt JSON must NOT be overwritten
    const storeFile = join(dir, 'relay-servers.json');
    writeFileSync(storeFile, '{corrupt', 'utf8');
    const badJson = await runCli({ action: 'list' });
    assert.equal(badJson.json.ok, false);
    assert.equal(badJson.json.code, 'corrupt_store');
    assert.equal(readFileSync(storeFile, 'utf8'), '{corrupt');

    // Legacy ARCHECK1 JSON must NOT be silently overwritten
    const legacy = JSON.stringify([
      { id: '11111111-1111-4111-8111-111111111111', name: 'Old', host: '127.0.0.1', port: 45480 },
    ]);
    writeFileSync(storeFile, legacy, 'utf8');
    const outLegacy = await runCli({ action: 'list' });
    assert.equal(outLegacy.json.ok, false);
    assert.equal(outLegacy.json.code, 'legacy_store');
    assert.equal(readFileSync(storeFile, 'utf8'), legacy);
  } finally {
    srv.stop();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Batch 3C: shared relay-conformance-vectors.json host matrix, IPv6 alias dedup, and relay-servers.json vs relay-nodes.json isolation', async () => {
  const fixturePath = resolve(HERE, '../../gateway/src/shared/__fixtures__/relay-conformance-vectors.json');
  const fixture = JSON.parse(readFileSync(fixturePath, 'utf8'));
  assert.equal(fixture.storeIsolation.production, 'relay-nodes.json');
  assert.equal(fixture.storeIsolation.standaloneCheck, 'relay-servers.json');
  assert.ok(Array.isArray(fixture.hostValidation) && fixture.hostValidation.length >= 20);

  for (const vec of fixture.hostValidation) {
    let prodOk = false;
    try {
      validateRelayHost(vec.host, { allowLoopback: false });
      prodOk = true;
    } catch {
      prodOk = false;
    }
    assert.equal(prodOk, vec.expectedProd, `RelayCheck prod host mismatch for "${vec.host}" (${vec.category})`);

    let loopbackOk = false;
    try {
      validateRelayHost(vec.host, { allowLoopback: true });
      loopbackOk = true;
    } catch {
      loopbackOk = false;
    }
    assert.equal(
      loopbackOk,
      vec.expectedAllowLoopback,
      `RelayCheck allowLoopback host mismatch for "${vec.host}" (${vec.category})`,
    );
  }

  // IPv6 canonicalization dedup + strict relay-servers.json vs relay-nodes.json isolation
  const dir = mkdtempSync(join(tmpdir(), 'ar-relay-iso-'));
  try {
    const prodFile = join(dir, fixture.storeIsolation.production);
    const standaloneFile = join(dir, fixture.storeIsolation.standaloneCheck);
    const sentinel = '{"version":1,"nodes":[],"deviceGrants":{}}\n';
    writeFileSync(prodFile, sentinel, 'utf8');

    const store = serverStore(dir, { allowLoopback: false });
    const first = await store({
      action: 'save',
      name: 'IPv6-A',
      host: '2001:db8::1',
      port: 443,
      fingerprint: SAMPLE_FP,
      gatewayId: SAMPLE_GID,
      gatewaySecret: SAMPLE_SECRET,
    });
    assert.equal(first.ok, true, first.error);

    // Same IPv6 address in expanded / leading-zero form MUST be rejected as duplicate_server
    const dupExpanded = await store({
      action: 'save',
      name: 'IPv6-B',
      host: '2001:0db8:0000:0000:0000:0000:0000:0001',
      port: 443,
      fingerprint: SAMPLE_FP,
      gatewayId: SAMPLE_GID,
      gatewaySecret: SAMPLE_SECRET,
    });
    assert.equal(dupExpanded.ok, false);
    assert.equal(dupExpanded.code, 'duplicate_server');

    const dupZero = await store({
      action: 'save',
      name: 'IPv6-C',
      host: '2001:db8::01',
      port: 443,
      fingerprint: SAMPLE_FP,
      gatewayId: SAMPLE_GID,
      gatewaySecret: SAMPLE_SECRET,
    });
    assert.equal(dupZero.ok, false);
    assert.equal(dupZero.code, 'duplicate_server');

    // Standalone store wrote ONLY relay-servers.json and left production relay-nodes.json untouched!
    assert.equal(readFileSync(prodFile, 'utf8'), sentinel);
    const persistedStandalone = JSON.parse(readFileSync(standaloneFile, 'utf8'));
    assert.equal(persistedStandalone.length, 1);
    assert.equal(persistedStandalone[0].host, '2001:db8::1');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
