// Local transport experiment only. Intentionally no CLI, URL, dial-out function,
// external listen interface, bearer link, dynamic registration or trip through the app.
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { Transform } from 'node:stream';
import { createServer } from 'node:tls';
import { performance } from 'node:perf_hooks';

export const WIRE = 'agentrelay-lab/1';
export const READY = 0x01;
const MAX_RECORD = 16_640; // TLS 1.3 ciphertext limit
const MAX_BYTES = 2 * 1024 * 1024;

class Budget {
  constructor(capacity, perSecond) {
    this.capacity = capacity;
    this.perSecond = perSecond;
    this.remaining = capacity;
    this.at = performance.now();
  }
  accept(n) {
    const at = performance.now();
    this.remaining = Math.min(this.capacity, this.remaining + (at - this.at) * this.perSecond / 1000);
    this.at = at;
    if (n > this.remaining) return false;
    this.remaining -= n;
    return true;
  }
}

// The relay checks only the outer shape of inner records. Authentication of
// their actual contents belongs to the two endpoints' TLS implementations.
export class RecordGate extends Transform {
  #pending = Buffer.alloc(0);
  #bytes = 0;
  #records = 0;
  #expected;
  #encrypted = false;
  #ccs = false;
  #rate = new Budget(128 * 1024, 512 * 1024);
  constructor(fromPhone) {
    super({ highWaterMark: 16_384 });
    this.#expected = fromPhone ? 1 : 2; // ClientHello / ServerHello
  }
  _transform(chunk, _encoding, callback) {
    this.#bytes += chunk.length;
    if (chunk.length > 16_384 || this.#bytes > MAX_BYTES || !this.#rate.accept(chunk.length)) {
      callback(Error('Transfer limit exceeded')); return;
    }
    const data = this.#pending.length ? Buffer.concat([this.#pending, chunk]) : chunk;
    let offset = 0;
    while (data.length - offset >= 5) {
      const kind = data[offset], version = data.readUInt16BE(offset + 1), length = data.readUInt16BE(offset + 3);
      const first = this.#records === 0;
      const compatibility = first && this.#expected === 1 && version === 0x0301;
      const ccs = !first && !this.#encrypted && !this.#ccs && kind === 20 && length === 1;
      if ((!compatibility && version !== 0x0303) || length > MAX_RECORD ||
          (first ? kind !== 22 || length < 38 : !ccs && (kind !== 23 || length < 17))) {
        callback(Error('Expected inner TLS')); return;
      }
      if (data.length - offset < 5 + length) break;
      // This lab accepts one complete, non-fragmented hello per endpoint. The
      // legacy_version field inside a TLS 1.3 hello is required to be 0x0303.
      if (++this.#records > 4096 || (first && (data[offset + 5] !== this.#expected ||
          data.readUIntBE(offset + 6, 3) !== length - 4 || data.readUInt16BE(offset + 9) !== 0x0303)) ||
          (ccs && data[offset + 5] !== 1)) {
        callback(Error('Invalid TLS record')); return;
      }
      if (ccs) this.#ccs = true;
      if (kind === 23) this.#encrypted = true;
      this.push(data.subarray(offset, offset + length + 5));
      offset += 5 + length;
    }
    this.#pending = data.subarray(offset);
    callback();
  }
  _flush(callback) {
    callback(this.#pending.length || !this.#encrypted ? Error('Incomplete TLS session') : null);
  }
}

export async function startLab(options) {
  const keys = ['ca', 'cert', 'key', 'phoneCert', 'desktopCert'];
  if (!options || Object.keys(options).length !== keys.length || keys.some(k => !Object.hasOwn(options, k))) {
    throw Error('Only fixed lab credentials accepted');
  }
  const { ca, cert, key, phoneCert, desktopCert } = options;
  const fingerprint = pem => new X509Certificate(pem).fingerprint256;
  const phonePin = fingerprint(phoneCert), desktopPin = fingerprint(desktopCert);
  if (new Set([phonePin, desktopPin, fingerprint(cert)]).size !== 3) throw Error('Distinct identities required');
  const peers = new Map();
  const earlyChecks = new WeakMap();
  const sockets = new Set();
  const admissions = new Budget(12, 1);
  let active = false, closed = false, deadline;
  const stopPair = () => {
    clearTimeout(deadline);
    active = false;
    const stale = [...peers.values()];
    peers.clear();
    for (const socket of stale) socket.destroy();
  };
  const server = createServer({
    ca, key, cert, requestCert: true, rejectUnauthorized: true, handshakeTimeout: 2_000,
    minVersion: 'TLSv1.3', maxVersion: 'TLSv1.3', ALPNProtocols: [WIRE], highWaterMark: 16_384,
  }, socket => {
    const pin = socket.getPeerX509Certificate()?.fingerprint256;
    const role = pin === phonePin ? 'phone' : pin === desktopPin ? 'desktop' : undefined;
    if (closed || !role || !socket.authorized || socket.alpnProtocol !== WIRE || peers.has(role) || active) {
      socket.destroy(); return;
    }
    peers.set(role, socket);
    const failed = () => { if (peers.get(role) === socket) stopPair(); };
    socket.once('close', failed);
    socket.once('error', failed);
    socket.setTimeout(8_000, failed);
    // An unpaired sender cannot send an address, queue data, or await a
    // replacement peer after the previous session has been torn down.
    socket.on('data', rejectEarly);
    function rejectEarly() { failed(); }
    earlyChecks.set(socket, rejectEarly);
    if (peers.size < 2) {
      deadline = setTimeout(stopPair, 5_000).unref();
      return;
    }
    clearTimeout(deadline);
    deadline = setTimeout(stopPair, 60_000).unref();
    active = true;
    const phone = peers.get('phone'), desktop = peers.get('desktop');
    for (const [source, destination] of [[phone, desktop], [desktop, phone]]) {
      source.off('data', earlyChecks.get(source));
      earlyChecks.delete(source);
      const gate = new RecordGate(source === phone);
      gate.on('error', failed);
      source.once('close', () => gate.destroy());
      // pipe observes write(false) and resumes only on drain. No stream is
      // retained or redirected to a future connection with the same identity.
      source.pipe(gate).pipe(destination);
    }
    desktop.write(Buffer.from([READY]));
    phone.write(Buffer.from([READY]));
  });
  server.maxConnections = 8;
  server.on('connection', raw => {
    if (closed || raw.remoteAddress !== '127.0.0.1' || !admissions.accept(1)) { raw.destroy(); return; }
    sockets.add(raw);
    raw.once('close', () => sockets.delete(raw));
  });
  server.on('tlsClientError', (_error, socket) => socket.destroy());
  server.listen({ host: '127.0.0.1', port: 0, exclusive: true });
  await once(server, 'listening');
  return {
    port: server.address().port,
    status: () => ({ waiting: active ? 0 : peers.size, active }),
    async close() {
      if (closed) return;
      closed = true;
      stopPair();
      for (const socket of sockets) socket.destroy();
      await new Promise(resolve => server.close(resolve));
    },
  };
}
