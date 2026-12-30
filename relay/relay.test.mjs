import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createRequire } from 'node:module';
import { randomBytes, X509Certificate } from 'node:crypto';
import { test } from 'node:test';
import { checkServerIdentity, connect, createServer } from 'node:tls';
import { Writable } from 'node:stream';
import { startLab, RecordGate, WIRE, READY } from './relay.mjs';

// Test-only PKI. Kept in memory, independent of all production trust stores.
const forge = createRequire(new URL('../gateway/package.json', import.meta.url))('node-forge');
const { pki } = forge;
function identity(name, authority) {
  const keys = pki.rsa.generateKeyPair(2048);
  const certificate = pki.createCertificate();
  certificate.publicKey = keys.publicKey;
  certificate.serialNumber = '01' + randomBytes(12).toString('hex');
  certificate.validity.notBefore = new Date(Date.now() - 60_000);
  certificate.validity.notAfter = new Date(Date.now() + 3600_000);
  certificate.setSubject([{ name: 'commonName', value: name }]);
  certificate.setIssuer(authority?.certificate.subject.attributes ?? certificate.subject.attributes);
  certificate.setExtensions(authority ? [
    { name: 'basicConstraints', cA: false, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyEncipherment: true },
    { name: 'extKeyUsage', serverAuth: true, clientAuth: true },
    { name: 'subjectAltName', altNames: [{ type: 2, value: name }] },
  ] : [
    { name: 'basicConstraints', cA: true, critical: true },
    { name: 'keyUsage', digitalSignature: true, keyCertSign: true, cRLSign: true },
  ]);
  certificate.sign(authority?.privateKey ?? keys.privateKey, forge.md.sha256.create());
  return { certificate, privateKey: keys.privateKey,
    cert: pki.certificateToPem(certificate), key: pki.privateKeyToPem(keys.privateKey) };
}
const ca = identity('lab-ca');
const relay = identity('relay.invalid', ca);
const phone = identity('phone.invalid', ca);
const desktop = identity('desktop.invalid', ca);
const stranger = identity('stranger.invalid', ca);
const sameName = identity('desktop.invalid', ca);
const settings = { ca: ca.cert, key: relay.key, cert: relay.cert, phoneCert: phone.cert, desktopCert: desktop.cert };
const creds = who => ({ ca: ca.cert, cert: who.cert, key: who.key, rejectUnauthorized: true,
  minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3' });
const pin = who => new X509Certificate(who.cert).fingerprint256;

async function lab(t) {
  const server = await startLab(settings);
  t.after(() => server.close());
  return server;
}
function dial(server, who, protocol = WIRE) {
  const socket = connect({ host: '127.0.0.1', port: server.port, servername: 'relay.invalid',
    ...(who ? creds(who) : { ca: ca.cert }), ALPNProtocols: [protocol],
    checkServerIdentity(name, cert) {
      return checkServerIdentity(name, cert) ?? (cert.fingerprint256 !== pin(relay) ? Error('Unexpected relay identity') : undefined);
    } });
  socket.on('error', () => {});
  socket.setTimeout(3000, () => socket.destroy(Error('timeout')));
  return socket;
}
async function admitted(server, who) {
  const socket = dial(server, who);
  const [ready] = await once(socket, 'data');
  assert.equal(socket.getPeerX509Certificate().fingerprint256, pin(relay));
  assert.equal(socket.authorized, true);
  assert.equal(socket.alpnProtocol, WIRE);
  assert.deepEqual(ready, Buffer.from([READY]));
  return socket;
}
const closed = socket => new Promise(resolve => socket.once('close', resolve));
const innerProtocol = 'agentrelay-lab-message/1';
async function wrappedSession(server, serverId = desktop, clientId = phone) {
  const [outerDesktop, outerPhone] = await Promise.all([admitted(server, desktop), admitted(server, phone)]);
  // The inner server never listens on an address. It only consumes the existing
  // paired pipe. The pin is independent of the relay's certificate and identity.
  const handler = createServer({ ...creds(serverId), requestCert: true, ALPNProtocols: [innerProtocol],
    handshakeTimeout: 2000 });
  const incoming = new Promise((resolve, reject) => {
    handler.once('tlsClientError', reject);
    handler.once('secureConnection', socket => {
      socket.on('error', () => {});
      if (!socket.authorized || socket.alpnProtocol !== innerProtocol ||
          socket.getPeerX509Certificate()?.fingerprint256 !== pin(phone)) {
        socket.destroy(); reject(Error('Unexpected phone identity')); return;
      }
      resolve(socket);
    });
  });
  handler.emit('connection', outerDesktop);
  const outgoing = connect({ ...creds(clientId), socket: outerPhone, servername: 'desktop.invalid',
    ALPNProtocols: [innerProtocol],
    checkServerIdentity(name, cert) {
      return checkServerIdentity(name, cert) ?? (cert.fingerprint256 !== pin(desktop) ? Error('Unexpected desktop identity') : undefined);
    } });
  outgoing.on('error', () => {});
  const [receiver] = await Promise.all([incoming, once(outgoing, 'secureConnect')]);
  assert.equal(outgoing.authorized, true);
  assert.equal(outgoing.getPeerX509Certificate().fingerprint256, pin(desktop));
  assert.equal(outgoing.alpnProtocol, innerProtocol);
  return [outgoing, receiver];
}

test('relay sees only inner TLS records in both directions', { timeout: 6000 }, async t => {
  const service = await lab(t);
  const wire = [];
  const transform = RecordGate.prototype._transform;
  t.mock.method(RecordGate.prototype, '_transform', function (bytes, encoding, done) {
    wire.push(Buffer.from(bytes));
    return transform.call(this, bytes, encoding, done);
  });
  const [a,b] = await wrappedSession(service);
  const first = Buffer.from('test request ' + randomBytes(32).toString('hex'));
  const second = Buffer.from('test response ' + randomBytes(32).toString('hex'));
  const receive = once(b, 'data');
  a.write(first);
  assert.deepEqual((await receive)[0], first);
  const reply = once(a, 'data');
  b.write(second);
  assert.deepEqual((await reply)[0], second);
  const relayed = Buffer.concat(wire);
  assert.ok(relayed.length > first.length + second.length);
  assert.ok(!relayed.includes(first) && !relayed.includes(second));
  assert.deepEqual(service.status(), { waiting:0, active:true });
  a.destroy(); b.destroy();
});

test('no destination parameter, anonymous admission, unpaired certificate or alternate ALPN', { timeout: 5000 }, async t => {
  await assert.rejects(startLab({ ...settings, target:'not-accepted.invalid' }), /fixed lab/);
  await assert.rejects(startLab({ ...settings, phoneCert:desktop.cert }), /Distinct/);
  const service = await lab(t);
  for (const socket of [dial(service, null), dial(service, stranger), dial(service, phone, 'other')]) {
    let admitted = false;
    socket.on('data', () => { admitted = true; });
    if (!socket.destroyed) await closed(socket);
    assert.equal(admitted, false);
  }
  assert.equal(service.status().waiting, 0);
});

test('duplicate, early, and plaintext traffic are refused, paired close tears down both ends', { timeout: 5000 }, async t => {
  const service = await lab(t);
  const early = dial(service, phone);
  const denied = closed(early);
  early.write('not an endpoint selector');
  await denied;
  const [a,b] = await Promise.all([admitted(service, phone), admitted(service, desktop)]);
  const duplicate = dial(service, phone);
  await closed(duplicate);
  assert.equal(service.status().active, true);
  const stopped = Promise.all([closed(a), closed(b)]);
  let seen = false;
  b.on('data', () => { seen = true; });
  a.write('GET / HTTP/1.1\r\n\r\n');
  await stopped;
  assert.equal(seen,false);
  assert.equal(service.status().active,false);
});

test('even an enrolled outer peer cannot substitute another identity for the inner TLS peer', {timeout:5000}, async t => {
  const service = await lab(t);
  await assert.rejects(wrappedSession(service, desktop, stranger), /Unexpected phone identity/);
});

test('a valid certificate for the same hostname still needs the paired desktop pin', {timeout:5000}, async t => {
  const service = await lab(t);
  await assert.rejects(wrappedSession(service, sameName), /Unexpected desktop identity/);
});

test('only an existing pair can exchange bounded multi-record data, and each reconnection starts empty', {timeout:5000}, async t => {
  const service = await lab(t);
  const [left,right] = await wrappedSession(service);
  const bytes = randomBytes(36_000);
  const chunks = [];
  const delivery = new Promise(resolve => {
    let length = 0;
    right.on('data', chunk => {
      chunks.push(chunk);
      length += chunk.length;
      if (length >= bytes.length) resolve(Buffer.concat(chunks));
    });
  });
  left.write(bytes);
  assert.deepEqual(await delivery, bytes);
  const done = closed(right);
  left.destroy();
  await done;
  assert.equal(service.status().active,false);
  const [again,target] = await wrappedSession(service);
  const second = once(target, 'data');
  again.write('fresh');
  assert.equal((await second)[0].toString(), 'fresh');
  again.destroy(); target.destroy();
});

test('caps traffic and stops reading for a slow consumer', async () => {
  const hello = Buffer.alloc(43);
  hello.set([22,3,1,0,38,1,0,0,34,3,3]);
  const packet = Buffer.alloc(16_384);
  packet.set([23,3,3,63,251]);
  const quota = new RecordGate(true);
  quota.resume();
  const error = once(quota, 'error');
  quota.write(hello);
  for (let n=0; n<16; n++) quota.write(packet);
  assert.match((await error)[0].message, /limit exceeded/);
  const gate = new RecordGate(true);
  const slow = new Writable({ highWaterMark:1, write() {} });
  gate.pipe(slow);
  gate.write(hello.subarray(0,2));
  gate.write(hello.subarray(2));
  assert.equal(gate.write(packet), false);
  assert.equal(gate.isPaused(), true);
  assert.ok(gate.readableLength <= 16_384);
  slow.destroy(); gate.destroy();
});
