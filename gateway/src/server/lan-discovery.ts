import dgram from 'node:dgram';
import { isIPv4 } from 'node:net';
import os from 'node:os';

export const MDNS_ADDRESS = '224.0.0.251';
export const MDNS_PORT = 5353;
export const DNS_SD_SERVICES = '_services._dns-sd._udp.local';
export const SERVICE_TYPE = '_agentrelay._tcp.local';

export const DNS_TYPE_A = 1;
export const DNS_TYPE_PTR = 12;
export const DNS_TYPE_TXT = 16;
export const DNS_TYPE_SRV = 33;
export const DNS_TYPE_ANY = 255;

export const DNS_CLASS_IN = 1;
export const DNS_CLASS_ANY = 255;
export const DNS_CLASS_CACHE_FLUSH = 0x8001;

const DNS_HEADER_LENGTH = 12;
const DNS_QR_RESPONSE_FLAG = 0x8000;
const DNS_RESPONSE_FLAGS = 0x8400; // QR=1, AA=1
const MAX_QUESTIONS = 32;
const MAX_POINTER_HOPS = 16;
const MAX_DNS_NAME_WIRE_LENGTH = 255;
const DEFAULT_TTL_SECONDS = 120;
const MIN_PEER_REPLY_INTERVAL_MS = 150;
const ANNOUNCE_SECOND_BURST_MS = 1_000;
const MAX_RATE_LIMIT_ENTRIES = 256;

const FINGERPRINT_HEX_RE = /^[0-9a-f]{64}$/i;
const VIRTUAL_INTERFACE_RE =
  /vmware|vmnet|virtualbox|vbox|vethernet|wsl|hyper-v|docker|podman|veth|virbr|tap|tun|utun|zerotier|hamachi|loopback/i;
const PHYSICAL_INTERFACE_RE = /\b(wi-?fi|wlan|en\d+|eth\d+|ethernet)\b|无线|以太网/i;

export interface MdnsQuestion {
  name: string;
  qtype: number;
  qclass: number;
  unicastResponse: boolean;
}

export interface BuildMdnsResponseOptions {
  fingerprint: string;
  port: number;
  ipv4Addresses: string[];
  ttl?: number | undefined;
}

export interface LanDiscoverySnapshot {
  fingerprint?: string | undefined;
  ips: string[];
}

export interface CreateLanDiscoveryOptions {
  port: number;
  getSnapshot: () => LanDiscoverySnapshot;
  createSocket?: (() => dgram.Socket) | undefined;
  interfaces?: (() => ReturnType<typeof os.networkInterfaces>) | undefined;
  now?: (() => number) | undefined;
}

export interface LanDiscovery {
  update(): void;
  close(): void;
  active(): boolean;
}

function normalizeFingerprint(fingerprint: string | undefined): string | null {
  if (!fingerprint || !FINGERPRINT_HEX_RE.test(fingerprint)) return null;
  return fingerprint.toLowerCase();
}

function ipv4ToUint32(ip: string): number | null {
  if (!isIPv4(ip)) return null;
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const a = Number(parts[0]);
  const b = Number(parts[1]);
  const c = Number(parts[2]);
  const d = Number(parts[3]);
  return (((a << 24) | (b << 16) | (c << 8) | d) >>> 0);
}

function ipv4ToBuffer(ip: string): Buffer {
  const parts = ip.split('.').map(Number);
  return Buffer.from([parts[0]!, parts[1]!, parts[2]!, parts[3]!]);
}

function isPrivateLanIPv4(ip: string): boolean {
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return a === 10 || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168);
}

function isAllowedMdnsQuerierIPv4(address: string): boolean {
  const ip = address.replace(/^::ffff:/i, '');
  if (!isIPv4(ip)) return false;
  const [a, b] = ip.split('.').map(Number);
  return (
    isPrivateLanIPv4(ip) ||
    a === 127 ||
    (a === 169 && b === 254)
  );
}

export function encodeDnsName(name: string): Buffer {
  const trimmed = name.endsWith('.') ? name.slice(0, -1) : name;
  if (trimmed.length === 0) return Buffer.from([0x00]);

  const labels = trimmed.split('.');
  const chunks: Buffer[] = [];
  let totalLength = 1; // trailing 0x00

  for (const label of labels) {
    const labelBytes = Buffer.from(label, 'utf8');
    if (labelBytes.length === 0 || labelBytes.length > 63) {
      throw new RangeError(`Invalid DNS label length (${labelBytes.length}) in "${name}"`);
    }
    totalLength += 1 + labelBytes.length;
    if (totalLength > MAX_DNS_NAME_WIRE_LENGTH) {
      throw new RangeError(`DNS name exceeds ${MAX_DNS_NAME_WIRE_LENGTH} wire bytes: "${name}"`);
    }
    chunks.push(Buffer.from([labelBytes.length]), labelBytes);
  }

  chunks.push(Buffer.from([0x00]));
  return Buffer.concat(chunks);
}

function decodeDnsName(
  packet: Buffer,
  startOffset: number,
  maxHops = MAX_POINTER_HOPS,
): { name: string; nextOffset: number } | null {
  let offset = startOffset;
  let nextOffset = -1;
  let hops = 0;
  let wireLength = 0;
  const labels: string[] = [];

  while (true) {
    if (offset < 0 || offset >= packet.length) return null;
    const len = packet[offset]!;

    if (len === 0) {
      if (nextOffset === -1) nextOffset = offset + 1;
      return { name: labels.join('.'), nextOffset };
    }

    const pointerBits = len & 0xc0;
    if (pointerBits === 0xc0) {
      if (offset + 1 >= packet.length) return null;
      hops += 1;
      if (hops > maxHops) return null;
      const pointer = ((len & 0x3f) << 8) | packet[offset + 1]!;
      if (pointer < DNS_HEADER_LENGTH || pointer >= packet.length || pointer === offset) {
        return null;
      }
      if (nextOffset === -1) nextOffset = offset + 2;
      offset = pointer;
      continue;
    }

    if (pointerBits !== 0) {
      return null;
    }

    const labelEnd = offset + 1 + len;
    if (labelEnd > packet.length) return null;

    wireLength += 1 + len;
    if (wireLength >= MAX_DNS_NAME_WIRE_LENGTH) return null;

    labels.push(packet.subarray(offset + 1, labelEnd).toString('utf8'));
    offset = labelEnd;
  }
}

export function parseMdnsQuestions(packet: Buffer): MdnsQuestion[] {
  if (!Buffer.isBuffer(packet) || packet.length < DNS_HEADER_LENGTH) return [];

  const flags = packet.readUInt16BE(2);
  if ((flags & DNS_QR_RESPONSE_FLAG) !== 0) return [];

  const qdcount = Math.min(packet.readUInt16BE(4), MAX_QUESTIONS);
  if (qdcount === 0) return [];

  const questions: MdnsQuestion[] = [];
  let offset = DNS_HEADER_LENGTH;

  for (let i = 0; i < qdcount; i += 1) {
    const decoded = decodeDnsName(packet, offset, MAX_POINTER_HOPS);
    if (!decoded || decoded.nextOffset + 4 > packet.length) {
      return [];
    }
    const qtype = packet.readUInt16BE(decoded.nextOffset);
    const rawClass = packet.readUInt16BE(decoded.nextOffset + 2);
    questions.push({
      name: decoded.name,
      qtype,
      qclass: rawClass & 0x7fff,
      unicastResponse: Boolean(rawClass & 0x8000),
    });
    offset = decoded.nextOffset + 4;
  }

  return questions;
}

function encodeResourceRecord(
  name: string,
  type: number,
  rrClass: number,
  ttl: number,
  rdata: Buffer,
): Buffer {
  const encodedName = encodeDnsName(name);
  const header = Buffer.allocUnsafe(10);
  header.writeUInt16BE(type, 0);
  header.writeUInt16BE(rrClass, 2);
  header.writeUInt32BE(ttl >>> 0, 4);
  header.writeUInt16BE(rdata.length, 8);
  return Buffer.concat([encodedName, header, rdata]);
}

function encodeTxtRdata(entries: string[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const bytes = Buffer.from(entry, 'utf8');
    if (bytes.length > 255) {
      throw new RangeError(`TXT entry exceeds 255 bytes: "${entry}"`);
    }
    parts.push(Buffer.from([bytes.length]), bytes);
  }
  return parts.length > 0 ? Buffer.concat(parts) : Buffer.from([0x00]);
}

function encodeSrvRdata(priority: number, weight: number, port: number, target: string): Buffer {
  const targetBytes = encodeDnsName(target);
  const header = Buffer.allocUnsafe(6);
  header.writeUInt16BE(priority, 0);
  header.writeUInt16BE(weight, 2);
  header.writeUInt16BE(port, 4);
  return Buffer.concat([header, targetBytes]);
}

function buildPacketFromAnswers(answers: Buffer[]): Buffer {
  const header = Buffer.alloc(DNS_HEADER_LENGTH);
  header.writeUInt16BE(0, 0); // ID = 0
  header.writeUInt16BE(DNS_RESPONSE_FLAGS, 2); // QR=1, AA=1
  header.writeUInt16BE(0, 4); // QDCOUNT = 0
  header.writeUInt16BE(answers.length, 6); // ANCOUNT
  header.writeUInt16BE(0, 8); // NSCOUNT = 0
  header.writeUInt16BE(0, 10); // ARCOUNT = 0
  return Buffer.concat([header, ...answers]);
}

function serviceIdentity(fingerprint: string) {
  const fp = normalizeFingerprint(fingerprint);
  if (!fp) {
    throw new RangeError('Invalid 64-character hex fingerprint');
  }
  const fp12 = fp.slice(0, 12);
  const fp16 = fp.slice(0, 16);
  return {
    fp12,
    fp16,
    instanceName: `agentrelay-${fp12}.${SERVICE_TYPE}`,
    targetHost: `agentrelay-${fp12}.local`,
  };
}

export function buildMdnsResponse(options: BuildMdnsResponseOptions): Buffer {
  const { fp16, instanceName, targetHost } = serviceIdentity(options.fingerprint);
  if (!Number.isInteger(options.port) || options.port < 1 || options.port > 65535) {
    throw new RangeError(`Invalid TCP port: ${options.port}`);
  }
  const ttl = options.ttl ?? DEFAULT_TTL_SECONDS;
  if (!Number.isInteger(ttl) || ttl < 0 || ttl > 0xffffffff) {
    throw new RangeError(`Invalid DNS TTL: ${ttl}`);
  }

  const uniqueIpv4s: string[] = [];
  const seen = new Set<string>();
  for (const ip of options.ipv4Addresses) {
    if (isIPv4(ip) && !seen.has(ip)) {
      seen.add(ip);
      uniqueIpv4s.push(ip);
    }
  }

  const answers: Buffer[] = [
    encodeResourceRecord(
      SERVICE_TYPE,
      DNS_TYPE_PTR,
      DNS_CLASS_IN,
      ttl,
      encodeDnsName(instanceName),
    ),
    encodeResourceRecord(
      instanceName,
      DNS_TYPE_SRV,
      DNS_CLASS_CACHE_FLUSH,
      ttl,
      encodeSrvRdata(0, 0, options.port, targetHost),
    ),
    encodeResourceRecord(
      instanceName,
      DNS_TYPE_TXT,
      DNS_CLASS_CACHE_FLUSH,
      ttl,
      encodeTxtRdata(['v=1', `fp=${fp16}`, `p=${options.port}`]),
    ),
    ...uniqueIpv4s.map(ip =>
      encodeResourceRecord(
        targetHost,
        DNS_TYPE_A,
        DNS_CLASS_CACHE_FLUSH,
        ttl,
        ipv4ToBuffer(ip),
      ),
    ),
  ];

  return buildPacketFromAnswers(answers);
}

function buildDnsSdEnumerationResponse(ttl = DEFAULT_TTL_SECONDS): Buffer {
  return buildPacketFromAnswers([
    encodeResourceRecord(
      DNS_SD_SERVICES,
      DNS_TYPE_PTR,
      DNS_CLASS_IN,
      ttl,
      encodeDnsName(SERVICE_TYPE),
    ),
  ]);
}

interface InterfaceAddressMeta {
  ifName: string;
  maskInt: number | null;
}

function collectInterfaceMeta(
  interfaces: ReturnType<typeof os.networkInterfaces>,
): Map<string, InterfaceAddressMeta[]> {
  const byIp = new Map<string, InterfaceAddressMeta[]>();
  for (const [ifName, entries] of Object.entries(interfaces)) {
    for (const entry of entries ?? []) {
      if (!entry || entry.internal || !isIPv4(entry.address)) continue;
      const maskInt = entry.netmask ? ipv4ToUint32(entry.netmask) : null;
      const list = byIp.get(entry.address) ?? [];
      list.push({ ifName, maskInt });
      byIp.set(entry.address, list);
    }
  }
  return byIp;
}

function scoreListeningIp(ip: string, metas: InterfaceAddressMeta[] | undefined): number {
  let score = 0;

  if (metas && metas.length > 0) {
    const allVirtual = metas.every(m => VIRTUAL_INTERFACE_RE.test(m.ifName));
    const anyPhysical = metas.some(
      m => PHYSICAL_INTERFACE_RE.test(m.ifName) && !VIRTUAL_INTERFACE_RE.test(m.ifName),
    );
    if (allVirtual) score += 100;
    else if (anyPhysical) score -= 20;
  }

  const octets = ip.split('.').map(Number);
  const a = octets[0]!;
  const b = octets[1]!;
  const d = octets[3]!;

  // VirtualBox Host-Only default range 192.168.56.0/24
  if (a === 192 && b === 168 && octets[2] === 56) {
    score += 40;
  }
  // Windows Hyper-V / WSL / Docker commonly allocate from 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) {
    score += 15;
  }
  // Host-only virtual switch adapters on a PC commonly assign the host .1 on a /24
  if (d === 1 && metas?.some(m => m.maskInt === 0xffffff00)) {
    score += 10;
  }

  return score;
}

export function selectResponseIpv4s(
  remoteAddress: string | undefined,
  listeningIps: string[],
  interfaces: ReturnType<typeof os.networkInterfaces> | undefined = os.networkInterfaces(),
): string[] {
  const uniqueListening: string[] = [];
  const seen = new Set<string>();
  for (const ip of listeningIps) {
    if (isIPv4(ip) && !seen.has(ip)) {
      seen.add(ip);
      uniqueListening.push(ip);
    }
  }
  if (uniqueListening.length === 0) return [];

  const metaByIp = collectInterfaceMeta(interfaces ?? {});
  const normalizedRemote = remoteAddress?.replace(/^::ffff:/i, '');
  const remoteInt = normalizedRemote ? ipv4ToUint32(normalizedRemote) : null;

  if (remoteInt !== null) {
    const matched: Array<{ ip: string; bestMask: number; score: number; index: number }> = [];
    uniqueListening.forEach((ip, index) => {
      const ipInt = ipv4ToUint32(ip);
      if (ipInt === null) return;
      const metas = metaByIp.get(ip);
      if (!metas) return;

      let bestMask = -1;
      for (const { maskInt } of metas) {
        if (maskInt !== null && maskInt !== 0) {
          if (((ipInt & maskInt) >>> 0) === ((remoteInt & maskInt) >>> 0)) {
            if (maskInt > bestMask) bestMask = maskInt;
          }
        }
      }
      if (bestMask > 0) {
        matched.push({
          ip,
          bestMask,
          score: scoreListeningIp(ip, metas),
          index,
        });
      }
    });

    if (matched.length > 0) {
      matched.sort((lhs, rhs) =>
        rhs.bestMask - lhs.bestMask || lhs.score - rhs.score || lhs.index - rhs.index,
      );
      return matched.map(item => item.ip);
    }
  }

  return uniqueListening
    .map((ip, index) => ({ ip, score: scoreListeningIp(ip, metaByIp.get(ip)), index }))
    .sort((lhs, rhs) => lhs.score - rhs.score || lhs.index - rhs.index)
    .map(item => item.ip);
}

export function createLanDiscovery(options: CreateLanDiscoveryOptions): LanDiscovery {
  const getInterfaces = options.interfaces ?? os.networkInterfaces;
  const now = options.now ?? Date.now;
  const makeSocket =
    options.createSocket ?? (() => dgram.createSocket({ type: 'udp4', reuseAddr: true }));

  let socket: dgram.Socket | null = null;
  let bound = false;
  let degraded = false;
  let closed = false;
  let burstTimer: ReturnType<typeof setTimeout> | null = null;
  let lastAnnouncedKey = '';
  let lastActiveState: { fingerprint: string; ips: string[] } | null = null;

  const joinedIps = new Set<string>();
  const rateLimitMap = new Map<string, number>();

  function clearBurstTimer() {
    if (burstTimer !== null) {
      clearTimeout(burstTimer);
      burstTimer = null;
    }
  }

  function degrade(error: unknown) {
    if (closed || degraded) return;
    degraded = true;
    bound = false;
    clearBurstTimer();
    joinedIps.clear();
    rateLimitMap.clear();
    const current = socket;
    socket = null;
    if (current) {
      try {
        current.close();
      } catch {
        // Ignore cleanup failure on degraded socket.
      }
    }
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[LAN] mDNS 发现服务未启用 (UDP 5353 不可用):', message);
  }

  function syncMemberships(activeIps: string[]) {
    if (!socket || !bound || closed || degraded) return;
    const desired = new Set(activeIps.filter(ip => isPrivateLanIPv4(ip)));

    for (const ip of [...joinedIps]) {
      if (!desired.has(ip)) {
        joinedIps.delete(ip);
        try {
          socket.dropMembership(MDNS_ADDRESS, ip);
        } catch {
          // Interface may have already vanished from the OS.
        }
      }
    }

    for (const ip of desired) {
      if (!joinedIps.has(ip)) {
        try {
          socket.addMembership(MDNS_ADDRESS, ip);
          joinedIps.add(ip);
        } catch {
          // Interface may not support multicast or is virtual/mocked; retry on next update.
        }
      }
    }
  }

  function sendMulticastOnInterfaces(
    fingerprint: string,
    activeIps: string[],
    ttl: number,
  ) {
    if (!socket || !bound || closed || degraded || activeIps.length === 0) return;
    const currentInterfaces = getInterfaces();
    for (const ifaceIp of activeIps) {
      const responseIps = selectResponseIpv4s(ifaceIp, activeIps, currentInterfaces);
      const packet = buildMdnsResponse({
        fingerprint,
        port: options.port,
        ipv4Addresses: responseIps.length > 0 ? responseIps : [ifaceIp],
        ttl,
      });
      try {
        socket.setMulticastInterface(ifaceIp);
      } catch {
        // Fallback to OS default multicast route when interface selection is unsupported.
      }
      try {
        socket.send(packet, MDNS_PORT, MDNS_ADDRESS, () => {});
      } catch {
        // Best-effort multicast announcement.
      }
    }
  }

  function allowRateLimitedReply(peerIp: string, category: string): boolean {
    const timestamp = now();
    if (rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
      for (const [key, lastAt] of rateLimitMap) {
        if (timestamp - lastAt >= MIN_PEER_REPLY_INTERVAL_MS * 10) {
          rateLimitMap.delete(key);
        }
      }
      if (rateLimitMap.size >= MAX_RATE_LIMIT_ENTRIES) {
        const oldestKey = rateLimitMap.keys().next().value;
        if (oldestKey !== undefined) rateLimitMap.delete(oldestKey);
      }
    }

    const key = `${peerIp}:${category}`;
    const previous = rateLimitMap.get(key);
    if (previous !== undefined && timestamp - previous < MIN_PEER_REPLY_INTERVAL_MS) {
      return false;
    }
    rateLimitMap.set(key, timestamp);
    return true;
  }

  function readActiveState(): { fingerprint: string; ips: string[] } | null {
    const snapshot = options.getSnapshot();
    const fp = normalizeFingerprint(snapshot.fingerprint);
    const ips = [...new Set(snapshot.ips.filter(ip => isIPv4(ip)))];
    if (!fp || ips.length === 0) return null;
    return { fingerprint: fp, ips };
  }

  function handleMessage(msg: Buffer, rinfo: dgram.RemoteInfo) {
    if (!socket || !bound || closed || degraded) return;
    if (!isAllowedMdnsQuerierIPv4(rinfo.address)) return;

    const state = readActiveState();
    if (!state) return;

    const questions = parseMdnsQuestions(msg);
    if (questions.length === 0) return;

    const { instanceName, targetHost } = serviceIdentity(state.fingerprint);
    const instanceLower = instanceName.toLowerCase();
    const hostLower = targetHost.toLowerCase();

    let matchedDnsSd = false;
    let matchedPtr = false;
    let matchedSrvOrTxt = false;
    let matchedA = false;
    let wantsUnicast = rinfo.port !== MDNS_PORT;

    for (const q of questions) {
      if (q.qclass !== DNS_CLASS_IN && q.qclass !== DNS_CLASS_ANY) continue;
      const qname = q.name.endsWith('.')
        ? q.name.slice(0, -1).toLowerCase()
        : q.name.toLowerCase();

      if (
        qname === DNS_SD_SERVICES &&
        (q.qtype === DNS_TYPE_PTR || q.qtype === DNS_TYPE_ANY)
      ) {
        matchedDnsSd = true;
        if (q.unicastResponse) wantsUnicast = true;
      } else if (
        qname === SERVICE_TYPE &&
        (q.qtype === DNS_TYPE_PTR || q.qtype === DNS_TYPE_ANY)
      ) {
        matchedPtr = true;
        if (q.unicastResponse) wantsUnicast = true;
      } else if (
        qname === instanceLower &&
        (q.qtype === DNS_TYPE_SRV || q.qtype === DNS_TYPE_TXT || q.qtype === DNS_TYPE_ANY)
      ) {
        matchedSrvOrTxt = true;
        if (q.unicastResponse) wantsUnicast = true;
      } else if (
        qname === hostLower &&
        (q.qtype === DNS_TYPE_A || q.qtype === DNS_TYPE_ANY)
      ) {
        matchedA = true;
        if (q.unicastResponse) wantsUnicast = true;
      }
    }

    const matchedService = matchedPtr || matchedSrvOrTxt || matchedA;
    if (!matchedDnsSd && !matchedService) return;

    const peerIp = rinfo.address.replace(/^::ffff:/i, '');
    const category = matchedA ? 'a' : matchedSrvOrTxt ? 'srv' : matchedPtr ? 'ptr' : 'sd';
    if (!allowRateLimitedReply(peerIp, category)) return;

    const currentInterfaces = getInterfaces();
    const selectedIps = selectResponseIpv4s(peerIp, state.ips, currentInterfaces);
    if (selectedIps.length === 0) return;

    let responsePacket: Buffer;
    if (matchedService) {
      responsePacket = buildMdnsResponse({
        fingerprint: state.fingerprint,
        port: options.port,
        ipv4Addresses: selectedIps,
        ttl: DEFAULT_TTL_SECONDS,
      });
      if (matchedDnsSd) {
        // Prepend _services._dns-sd._udp.local PTR if both were requested in one query packet
        const enumRecord = encodeResourceRecord(
          DNS_SD_SERVICES,
          DNS_TYPE_PTR,
          DNS_CLASS_IN,
          DEFAULT_TTL_SECONDS,
          encodeDnsName(SERVICE_TYPE),
        );
        const origCount = responsePacket.readUInt16BE(6);
        const merged = Buffer.concat([
          responsePacket.subarray(0, DNS_HEADER_LENGTH),
          enumRecord,
          responsePacket.subarray(DNS_HEADER_LENGTH),
        ]);
        merged.writeUInt16BE(origCount + 1, 6);
        responsePacket = merged;
      }
    } else {
      responsePacket = buildDnsSdEnumerationResponse(DEFAULT_TTL_SECONDS);
    }

    if (wantsUnicast) {
      try {
        socket.send(responsePacket, rinfo.port, peerIp, () => {});
      } catch {
        // Ignore transient send failure.
      }
    } else {
      try {
        socket.setMulticastInterface(selectedIps[0]!);
      } catch {
        // Fallback to default multicast interface if unsupported.
      }
      try {
        socket.send(responsePacket, MDNS_PORT, MDNS_ADDRESS, () => {});
      } catch {
        // Ignore transient send failure.
      }
    }
  }

  function update() {
    if (closed || degraded || !socket || !bound) return;

    const snapshot = options.getSnapshot();
    const validIps = [...new Set(snapshot.ips.filter(ip => isIPv4(ip)))];
    syncMemberships(validIps);

    const fp = normalizeFingerprint(snapshot.fingerprint);
    const sortedIps = [...validIps].sort();
    const nextKey = fp && sortedIps.length > 0 ? `${fp}|${sortedIps.join(',')}` : '';

    if (nextKey === lastAnnouncedKey) return;

    clearBurstTimer();
    lastAnnouncedKey = nextKey;

    if (!fp || validIps.length === 0) {
      lastActiveState = null;
      return;
    }

    lastActiveState = { fingerprint: fp, ips: validIps };
    sendMulticastOnInterfaces(fp, validIps, DEFAULT_TTL_SECONDS);

    burstTimer = setTimeout(() => {
      burstTimer = null;
      if (closed || degraded || lastAnnouncedKey !== nextKey) return;
      sendMulticastOnInterfaces(fp, validIps, DEFAULT_TTL_SECONDS);
    }, ANNOUNCE_SECOND_BURST_MS);
    burstTimer.unref?.();
  }

  function close() {
    if (closed) return;
    closed = true;
    clearBurstTimer();

    const current = socket;
    const wasBound = bound && !degraded;
    socket = null;
    bound = false;
    joinedIps.clear();
    rateLimitMap.clear();

    if (current) {
      if (wasBound) {
        const goodbyeState = readActiveState() ?? lastActiveState;
        if (goodbyeState && goodbyeState.ips.length > 0) {
          const currentInterfaces = getInterfaces();
          for (const ifaceIp of goodbyeState.ips) {
            try {
              const responseIps = selectResponseIpv4s(ifaceIp, goodbyeState.ips, currentInterfaces);
              const goodbye = buildMdnsResponse({
                fingerprint: goodbyeState.fingerprint,
                port: options.port,
                ipv4Addresses: responseIps.length > 0 ? responseIps : [ifaceIp],
                ttl: 0,
              });
              try {
                current.setMulticastInterface(ifaceIp);
              } catch {
                // Ignore if interface already went down.
              }
              current.send(goodbye, MDNS_PORT, MDNS_ADDRESS, () => {});
            } catch {
              // Best-effort goodbye packet.
            }
          }
        }
      }
      try {
        current.close();
      } catch {
        // Ignore close error.
      }
    }
  }

  try {
    const created = makeSocket();
    socket = created;
    created.unref?.();
    created.on('error', error => {
      if (!bound) {
        degrade(error);
      }
    });
    created.on('message', handleMessage);
    created.once('listening', () => {
      if (closed || degraded || socket !== created) return;
      bound = true;
      try {
        created.setMulticastTTL(255);
      } catch {
        // Optional socket option; ignore if unsupported.
      }
      try {
        created.setMulticastLoopback(true);
      } catch {
        // Optional socket option; ignore if unsupported.
      }
      update();
    });
    created.bind(MDNS_PORT);
  } catch (error) {
    degrade(error);
  }

  return { update, close, active: () => bound && !closed && !degraded && joinedIps.size > 0 };
}
