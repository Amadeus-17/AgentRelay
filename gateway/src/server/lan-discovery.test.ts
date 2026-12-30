import type dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import type os from 'node:os';
import { describe, expect, it, vi } from 'vitest';
import {
  buildMdnsResponse,
  createLanDiscovery,
  DNS_CLASS_CACHE_FLUSH,
  DNS_CLASS_IN,
  DNS_SD_SERVICES,
  DNS_TYPE_A,
  DNS_TYPE_ANY,
  DNS_TYPE_PTR,
  DNS_TYPE_SRV,
  DNS_TYPE_TXT,
  encodeDnsName,
  MDNS_ADDRESS,
  MDNS_PORT,
  parseMdnsQuestions,
  selectResponseIpv4s,
  SERVICE_TYPE,
} from './lan-discovery.js';

const SAMPLE_FINGERPRINT =
  'A1B2C3D4E5F60718293A4B5C6D7E8F90112233445566778899AABBCCDDEEFF00';

function buildQueryPacket(
  questions: Array<{ name: string; qtype: number; qclass?: number; qu?: boolean }>,
  flags = 0x0000,
): Buffer {
  const header = Buffer.alloc(12);
  header.writeUInt16BE(0, 0);
  header.writeUInt16BE(flags, 2);
  header.writeUInt16BE(questions.length, 4);
  const encodedQuestions = questions.map(q => {
    const name = encodeDnsName(q.name);
    const tail = Buffer.alloc(4);
    tail.writeUInt16BE(q.qtype, 0);
    const rawClass = ((q.qclass ?? DNS_CLASS_IN) & 0x7fff) | (q.qu ? 0x8000 : 0);
    tail.writeUInt16BE(rawClass, 2);
    return Buffer.concat([name, tail]);
  });
  return Buffer.concat([header, ...encodedQuestions]);
}

function readUncompressedName(buf: Buffer, startOffset: number): { name: string; nextOffset: number } {
  const labels: string[] = [];
  let offset = startOffset;
  while (offset < buf.length) {
    const len = buf[offset]!;
    if (len === 0) {
      return { name: labels.join('.'), nextOffset: offset + 1 };
    }
    labels.push(buf.subarray(offset + 1, offset + 1 + len).toString('utf8'));
    offset += 1 + len;
  }
  throw new Error('Unexpected end of DNS name');
}

interface ParsedResourceRecord {
  name: string;
  type: number;
  rrClass: number;
  ttl: number;
  rdata: Buffer;
}

function parseDnsResponse(packet: Buffer) {
  expect(packet.length).toBeGreaterThanOrEqual(12);
  const id = packet.readUInt16BE(0);
  const flags = packet.readUInt16BE(2);
  const qdcount = packet.readUInt16BE(4);
  const ancount = packet.readUInt16BE(6);
  const nscount = packet.readUInt16BE(8);
  const arcount = packet.readUInt16BE(10);

  let offset = 12;
  const answers: ParsedResourceRecord[] = [];
  for (let i = 0; i < ancount; i += 1) {
    const { name, nextOffset } = readUncompressedName(packet, offset);
    const type = packet.readUInt16BE(nextOffset);
    const rrClass = packet.readUInt16BE(nextOffset + 2);
    const ttl = packet.readUInt32BE(nextOffset + 4);
    const rdlength = packet.readUInt16BE(nextOffset + 8);
    const rdataStart = nextOffset + 10;
    const rdata = packet.subarray(rdataStart, rdataStart + rdlength);
    answers.push({ name, type, rrClass, ttl, rdata });
    offset = rdataStart + rdlength;
  }
  expect(offset).toBe(packet.length);
  return { id, flags, qdcount, ancount, nscount, arcount, answers };
}

function decodeTxtEntries(rdata: Buffer): string[] {
  const entries: string[] = [];
  let offset = 0;
  while (offset < rdata.length) {
    const len = rdata[offset]!;
    entries.push(rdata.subarray(offset + 1, offset + 1 + len).toString('utf8'));
    offset += 1 + len;
  }
  return entries;
}

function makeIpv4Entry(address: string, netmask: string): os.NetworkInterfaceInfo {
  return {
    address,
    netmask,
    family: 'IPv4',
    mac: '00:11:22:33:44:55',
    internal: false,
    cidr: null,
  };
}

class FakeUdpSocket extends EventEmitter {
  boundPort: number | null = null;
  closed = false;
  memberships = new Set<string>();
  multicastInterface: string | null = null;
  sent: Array<{ packet: Buffer; port: number; address: string; multicastIf: string | null }> = [];

  bind(port: number) {
    this.boundPort = port;
    this.emit('listening');
    return this;
  }

  unref() {
    return this;
  }

  setMulticastTTL(_ttl: number) {
    return _ttl;
  }

  setMulticastLoopback(_flag: boolean) {
    return _flag;
  }

  setMulticastInterface(iface: string) {
    this.multicastInterface = iface;
  }

  addMembership(multicastAddress: string, multicastInterface?: string) {
    this.memberships.add(`${multicastAddress}@${multicastInterface ?? ''}`);
  }

  dropMembership(multicastAddress: string, multicastInterface?: string) {
    this.memberships.delete(`${multicastAddress}@${multicastInterface ?? ''}`);
  }

  send(msg: Buffer, port: number, address: string, callback?: (err: Error | null) => void) {
    this.sent.push({
      packet: Buffer.from(msg),
      port,
      address,
      multicastIf: this.multicastInterface,
    });
    callback?.(null);
  }

  close(callback?: () => void) {
    this.closed = true;
    callback?.();
  }
}

describe('encodeDnsName & parseMdnsQuestions', () => {
  it('encodes standard DNS names and strips trailing dot', () => {
    const withoutDot = encodeDnsName('_agentrelay._tcp.local');
    const withDot = encodeDnsName('_agentrelay._tcp.local.');
    expect(withDot).toEqual(withoutDot);
    expect(withoutDot).toEqual(
      Buffer.from([
        11, ...Buffer.from('_agentrelay'),
        4, ...Buffer.from('_tcp'),
        5, ...Buffer.from('local'),
        0,
      ]),
    );
    expect(encodeDnsName('')).toEqual(Buffer.from([0]));
    expect(() => encodeDnsName('bad..name.local')).toThrow(RangeError);
    expect(() => encodeDnsName(`${'a'.repeat(64)}.local`)).toThrow(RangeError);
  });

  it('parses standard QM and QU questions', () => {
    const packet = buildQueryPacket([
      { name: '_agentrelay._tcp.local.', qtype: DNS_TYPE_PTR, qu: false },
      { name: 'agentrelay-a1b2c3d4e5f6.local', qtype: DNS_TYPE_A, qu: true },
    ]);

    expect(parseMdnsQuestions(packet)).toEqual([
      {
        name: '_agentrelay._tcp.local',
        qtype: DNS_TYPE_PTR,
        qclass: DNS_CLASS_IN,
        unicastResponse: false,
      },
      {
        name: 'agentrelay-a1b2c3d4e5f6.local',
        qtype: DNS_TYPE_A,
        qclass: DNS_CLASS_IN,
        unicastResponse: true,
      },
    ]);
  });

  it('decodes compressed pointer names safely', () => {
    // Question 1 at offset 12: _agentrelay._tcp.local (1 + 11 + 1 + 4 + 1 + 5 + 1 = 24 bytes) + 4 bytes QTYPE/QCLASS
    const header = Buffer.alloc(12);
    header.writeUInt16BE(2, 4); // QDCOUNT = 2
    const q1 = Buffer.concat([
      encodeDnsName('_agentrelay._tcp.local'),
      Buffer.from([0x00, DNS_TYPE_PTR, 0x00, DNS_CLASS_IN]),
    ]);
    // Question 2: label "agentrelay-a1b2c3d4e5f6" + pointer to offset 12 (0xc0, 0x0c) + SRV + QU class
    const instanceLabel = Buffer.from('agentrelay-a1b2c3d4e5f6', 'utf8');
    const q2 = Buffer.concat([
      Buffer.from([instanceLabel.length]),
      instanceLabel,
      Buffer.from([0xc0, 0x0c]),
      Buffer.from([0x00, DNS_TYPE_SRV, 0x80, DNS_CLASS_IN]),
    ]);

    const parsed = parseMdnsQuestions(Buffer.concat([header, q1, q2]));
    expect(parsed).toEqual([
      {
        name: '_agentrelay._tcp.local',
        qtype: DNS_TYPE_PTR,
        qclass: DNS_CLASS_IN,
        unicastResponse: false,
      },
      {
        name: 'agentrelay-a1b2c3d4e5f6._agentrelay._tcp.local',
        qtype: DNS_TYPE_SRV,
        qclass: DNS_CLASS_IN,
        unicastResponse: true,
      },
    ]);
  });

  it('safely rejects short packets, QR=1 responses, truncated labels, and looping pointers', () => {
    // Too short (< 12 bytes)
    expect(parseMdnsQuestions(Buffer.alloc(11))).toEqual([]);

    // QR=1 response packet ignored
    const responseLookingPacket = buildQueryPacket(
      [{ name: '_agentrelay._tcp.local', qtype: DNS_TYPE_PTR }],
      0x8400,
    );
    expect(parseMdnsQuestions(responseLookingPacket)).toEqual([]);

    // Truncated label
    const truncatedLabel = Buffer.alloc(15);
    truncatedLabel.writeUInt16BE(1, 4);
    truncatedLabel[12] = 10; // claims 10 bytes, only 2 follow
    expect(parseMdnsQuestions(truncatedLabel)).toEqual([]);

    // Truncated pointer (missing second byte)
    const truncatedPointer = Buffer.alloc(13);
    truncatedPointer.writeUInt16BE(1, 4);
    truncatedPointer[12] = 0xc0;
    expect(parseMdnsQuestions(truncatedPointer)).toEqual([]);

    // Self-referencing pointer at offset 12 -> 12
    const selfLoop = Buffer.alloc(18);
    selfLoop.writeUInt16BE(1, 4);
    selfLoop[12] = 0xc0;
    selfLoop[13] = 0x0c;
    selfLoop.writeUInt16BE(DNS_TYPE_PTR, 14);
    selfLoop.writeUInt16BE(DNS_CLASS_IN, 16);
    expect(parseMdnsQuestions(selfLoop)).toEqual([]);

    // Mutual 2-hop pointer cycle: offset 12 -> offset 18 -> offset 12
    const cycle = Buffer.alloc(24);
    cycle.writeUInt16BE(1, 4);
    cycle.set([3, 0x66, 0x6f, 0x6f, 0xc0, 18], 12); // "foo" + ptr(18) at 12..17
    cycle.set([0xc0, 12], 18); // ptr(12) at 18..19
    cycle.writeUInt16BE(DNS_TYPE_PTR, 20);
    cycle.writeUInt16BE(DNS_CLASS_IN, 22);
    expect(parseMdnsQuestions(cycle)).toEqual([]);

    // Pointer into DNS header (< 12) rejected
    const headerPtr = Buffer.alloc(18);
    headerPtr.writeUInt16BE(1, 4);
    headerPtr.set([0xc0, 0x04, 0x00, DNS_TYPE_PTR, 0x00, DNS_CLASS_IN], 12);
    expect(parseMdnsQuestions(headerPtr)).toEqual([]);
  });

  it('caps parsed questions at 32 when qdcount exceeds 32', () => {
    const many = Array.from({ length: 40 }, (_, i) => ({
      name: `host-${i}.local`,
      qtype: DNS_TYPE_A,
    }));
    const packet = buildQueryPacket(many);
    const parsed = parseMdnsQuestions(packet);
    expect(parsed).toHaveLength(32);
    expect(parsed[0]?.name).toBe('host-0.local');
    expect(parsed[31]?.name).toBe('host-31.local');
  });
});

describe('buildMdnsResponse', () => {
  it('encodes valid PTR, SRV, TXT (v=1, fp=<16>, p=4547), and A records with default TTL=120', () => {
    const packet = buildMdnsResponse({
      fingerprint: SAMPLE_FINGERPRINT,
      port: 4547,
      ipv4Addresses: ['10.20.65.171'],
    });

    const parsed = parseDnsResponse(packet);
    expect(parsed.id).toBe(0);
    expect(parsed.flags).toBe(0x8400);
    expect(parsed.qdcount).toBe(0);
    expect(parsed.ancount).toBe(4);
    expect(parsed.nscount).toBe(0);
    expect(parsed.arcount).toBe(0);

    const expectedInstance = 'agentrelay-a1b2c3d4e5f6._agentrelay._tcp.local';
    const expectedHost = 'agentrelay-a1b2c3d4e5f6.local';

    const [ptr, srv, txt, a] = parsed.answers;
    expect(ptr).toBeDefined();
    expect(ptr!.name).toBe(SERVICE_TYPE);
    expect(ptr!.type).toBe(DNS_TYPE_PTR);
    expect(ptr!.rrClass).toBe(DNS_CLASS_IN);
    expect(ptr!.ttl).toBe(120);
    expect(readUncompressedName(ptr!.rdata, 0).name).toBe(expectedInstance);

    expect(srv).toBeDefined();
    expect(srv!.name).toBe(expectedInstance);
    expect(srv!.type).toBe(DNS_TYPE_SRV);
    expect(srv!.rrClass).toBe(DNS_CLASS_CACHE_FLUSH);
    expect(srv!.ttl).toBe(120);
    expect(srv!.rdata.readUInt16BE(0)).toBe(0); // priority
    expect(srv!.rdata.readUInt16BE(2)).toBe(0); // weight
    expect(srv!.rdata.readUInt16BE(4)).toBe(4547); // port
    expect(readUncompressedName(srv!.rdata, 6).name).toBe(expectedHost);

    expect(txt).toBeDefined();
    expect(txt!.name).toBe(expectedInstance);
    expect(txt!.type).toBe(DNS_TYPE_TXT);
    expect(txt!.rrClass).toBe(DNS_CLASS_CACHE_FLUSH);
    expect(txt!.ttl).toBe(120);
    expect(decodeTxtEntries(txt!.rdata)).toEqual([
      'v=1',
      'fp=a1b2c3d4e5f60718',
      'p=4547',
    ]);

    expect(a).toBeDefined();
    expect(a!.name).toBe(expectedHost);
    expect(a!.type).toBe(DNS_TYPE_A);
    expect(a!.rrClass).toBe(DNS_CLASS_CACHE_FLUSH);
    expect(a!.ttl).toBe(120);
    expect([...a!.rdata]).toEqual([10, 20, 65, 171]);
  });

  it('emits TTL=0 goodbye packets when ttl is 0', () => {
    const goodbye = buildMdnsResponse({
      fingerprint: SAMPLE_FINGERPRINT,
      port: 4547,
      ipv4Addresses: ['10.20.65.171', '192.168.10.7'],
      ttl: 0,
    });

    const parsed = parseDnsResponse(goodbye);
    expect(parsed.ancount).toBe(5);
    for (const record of parsed.answers) {
      expect(record.ttl).toBe(0);
    }
  });
});

describe('selectResponseIpv4s', () => {
  const multiHomedWindowsInterfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
    'VMware Network Adapter VMnet8': [makeIpv4Entry('192.168.179.1', '255.255.255.0')],
    Ethernet: [makeIpv4Entry('192.168.10.7', '255.255.255.0')],
    'Wi-Fi': [makeIpv4Entry('10.20.65.171', '255.254.0.0')],
  };

  it('picks ONLY 10.20.65.171 for a phone on 10.20.201.161 over /15 (255.254.0.0) when VMware and Ethernet also listen', () => {
    const listening = ['192.168.179.1', '192.168.10.7', '10.20.65.171'];

    expect(
      selectResponseIpv4s('10.20.201.161', listening, multiHomedWindowsInterfaces),
    ).toEqual(['10.20.65.171']);

    // Also across the /15 boundary (10.20.x.x <-> 10.21.x.x share 10.20.0.0/15!) and IPv4-mapped IPv6
    expect(
      selectResponseIpv4s('::ffff:10.21.42.99', listening, multiHomedWindowsInterfaces),
    ).toEqual(['10.20.65.171']);

    // Ethernet peer gets ONLY Ethernet IP
    expect(
      selectResponseIpv4s('192.168.10.50', listening, multiHomedWindowsInterfaces),
    ).toEqual(['192.168.10.7']);
  });

  it('prefers physical standard LAN interfaces over virtual adapters when no subnet matches', () => {
    const listening = ['192.168.179.1', '192.168.10.7', '10.20.65.171'];
    const fallback = selectResponseIpv4s(undefined, listening, multiHomedWindowsInterfaces);
    expect(fallback).toEqual(['192.168.10.7', '10.20.65.171', '192.168.179.1']);
  });
});

describe('createLanDiscovery responder', () => {
  it('announces in 2 bursts on state changes, responds with subnet-matched IPs, rate-limits bursts, and sends TTL=0 goodbye on close', () => {
    vi.useFakeTimers();
    try {
      const socket = new FakeUdpSocket();
      let nowMs = 1_000;
      let snapshotIps = ['192.168.179.1', '10.20.65.171'];
      const interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {
        'VMware Network Adapter VMnet8': [makeIpv4Entry('192.168.179.1', '255.255.255.0')],
        'Wi-Fi': [makeIpv4Entry('10.20.65.171', '255.254.0.0')],
      };

      const discovery = createLanDiscovery({
        port: 4547,
        getSnapshot: () => ({ fingerprint: SAMPLE_FINGERPRINT, ips: snapshotIps }),
        createSocket: () => socket as unknown as dgram.Socket,
        interfaces: () => interfaces,
        now: () => nowMs,
      });

      expect(socket.boundPort).toBe(MDNS_PORT);
      expect(discovery.active()).toBe(true);
      expect(socket.memberships).toEqual(
        new Set([`${MDNS_ADDRESS}@192.168.179.1`, `${MDNS_ADDRESS}@10.20.65.171`]),
      );
      // Initial 0ms announcement burst (one per listening interface)
      expect(socket.sent).toHaveLength(2);

      // Calling update() with unchanged IPs & fingerprint does NOT re-announce
      discovery.update();
      expect(socket.sent).toHaveLength(2);

      // Second burst fires at 1000ms
      vi.advanceTimersByTime(1_000);
      expect(socket.sent).toHaveLength(4);

      socket.sent.length = 0;

      // QM multicast query from phone on 10.20.201.161:5353 -> multicast reply with ONLY 10.20.65.171
      const ptrQuery = buildQueryPacket([{ name: SERVICE_TYPE, qtype: DNS_TYPE_PTR, qu: false }]);
      socket.emit('message', ptrQuery, {
        address: '10.20.201.161',
        family: 'IPv4',
        port: MDNS_PORT,
        size: ptrQuery.length,
      });
      expect(socket.sent).toHaveLength(1);
      expect(socket.sent[0]!.address).toBe(MDNS_ADDRESS);
      expect(socket.sent[0]!.port).toBe(MDNS_PORT);
      expect(socket.sent[0]!.multicastIf).toBe('10.20.65.171');
      const ptrReplyRecords = parseDnsResponse(socket.sent[0]!.packet).answers;
      const aRecords = ptrReplyRecords.filter(r => r.type === DNS_TYPE_A);
      expect(aRecords).toHaveLength(1);
      expect([...aRecords[0]!.rdata]).toEqual([10, 20, 65, 171]);

      // Immediate duplicate PTR flood 10ms later from same peer is rate-limited
      nowMs += 10;
      socket.emit('message', ptrQuery, {
        address: '10.20.201.161',
        family: 'IPv4',
        port: MDNS_PORT,
        size: ptrQuery.length,
      });
      expect(socket.sent).toHaveLength(1);

      // Immediate follow-up QU unicast SRV query IS answered immediately via unicast
      const srvQuQuery = buildQueryPacket([
        {
          name: 'agentrelay-a1b2c3d4e5f6._agentrelay._tcp.local',
          qtype: DNS_TYPE_SRV,
          qu: true,
        },
      ]);
      socket.emit('message', srvQuQuery, {
        address: '10.20.201.161',
        family: 'IPv4',
        port: MDNS_PORT,
        size: srvQuQuery.length,
      });
      expect(socket.sent).toHaveLength(2);
      expect(socket.sent[1]!.address).toBe('10.20.201.161');
      expect(socket.sent[1]!.port).toBe(MDNS_PORT);

      // _services._dns-sd._udp.local query from legacy unicast port (!== 5353) replies unicast
      const dnsSdQuery = buildQueryPacket([
        { name: DNS_SD_SERVICES, qtype: DNS_TYPE_ANY, qu: false },
      ]);
      socket.emit('message', dnsSdQuery, {
        address: '10.20.201.161',
        family: 'IPv4',
        port: 54321,
        size: dnsSdQuery.length,
      });
      expect(socket.sent).toHaveLength(3);
      expect(socket.sent[2]!.address).toBe('10.20.201.161');
      expect(socket.sent[2]!.port).toBe(54321);
      const sdParsed = parseDnsResponse(socket.sent[2]!.packet);
      expect(sdParsed.answers[0]?.name).toBe(DNS_SD_SERVICES);
      expect(readUncompressedName(sdParsed.answers[0]!.rdata, 0).name).toBe(SERVICE_TYPE);

      // Removing VMware interface drops membership on update()
      snapshotIps = ['10.20.65.171'];
      discovery.update();
      expect(socket.memberships).toEqual(new Set([`${MDNS_ADDRESS}@10.20.65.171`]));

      // close() sends TTL=0 goodbye packet and closes socket
      socket.sent.length = 0;
      discovery.close();
      expect(discovery.active()).toBe(false);
      expect(socket.closed).toBe(true);
      expect(socket.sent).toHaveLength(1);
      const goodbyeParsed = parseDnsResponse(socket.sent[0]!.packet);
      expect(goodbyeParsed.answers.every(r => r.ttl === 0)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('degrades gracefully into a no-op with a single warning when UDP 5353 bind fails', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const failingSocket = new FakeUdpSocket();
      failingSocket.bind = () => {
        failingSocket.emit('error', Object.assign(new Error('bind EADDRINUSE 0.0.0.0:5353'), { code: 'EADDRINUSE' }));
        return failingSocket;
      };

      const discovery = createLanDiscovery({
        port: 4547,
        getSnapshot: () => ({ fingerprint: SAMPLE_FINGERPRINT, ips: ['10.20.65.171'] }),
        createSocket: () => failingSocket as unknown as dgram.Socket,
      });

      expect(() => discovery.update()).not.toThrow();
      expect(discovery.active()).toBe(false);
      expect(() => discovery.close()).not.toThrow();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
