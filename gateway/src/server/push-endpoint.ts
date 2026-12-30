import { lookup } from 'node:dns';
import https from 'node:https';
import { BlockList, isIP, type LookupFunction } from 'node:net';

export function allowedPushEndpoint(value: string): boolean {
  if (value.length > 4096) return false;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port && url.port !== '443') return false;
    const host = url.hostname.toLowerCase();
    return host === 'fcm.googleapis.com' || host === 'updates.push.services.mozilla.com'
      || host === 'push.services.mozilla.com' || host === 'web.push.apple.com'
      || /^[a-z0-9-]+\.notify\.windows\.com$/.test(host);
  } catch { return false; }
}

const privateIPs = new BlockList();
for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4]] as const) {
  privateIPs.addSubnet(address, prefix, 'ipv4');
}
privateIPs.addSubnet('2001:db8::', 32, 'ipv6');
privateIPs.addSubnet('2002::', 16, 'ipv6');
export function publicPushAddress(address: string): boolean {
  const kind = isIP(address);
  return kind === 4 ? !privateIPs.check(address, 'ipv4')
    : kind === 6 && /^[23]/.test(address) && !privateIPs.check(address, 'ipv6');
}

/** Resolve and reject non-public addresses at connect time, not only at registration. */
export function pushDeliveryAgent(): https.Agent {
  const secureLookup: LookupFunction = (hostname, options, callback) => {
    lookup(hostname, { all: true, verbatim: true }, (error, addresses) => {
      if (error || !addresses.length || addresses.some(entry => !publicPushAddress(entry.address))) {
        callback(error ?? new Error('Push endpoint resolved to a non-public address.'), '', 4); return;
      }
      // Node's autoSelectFamily requests all records through the same callback.
      if ('all' in options && options.all) (callback as unknown as (error: null, values: typeof addresses) => void)(null, addresses);
      else callback(null, addresses[0]!.address, addresses[0]!.family);
    });
  };
  return new https.Agent({ keepAlive: true, maxSockets: 4, maxFreeSockets: 2, timeout: 10_000, lookup: secureLookup });
}
