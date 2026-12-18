import { Agent, request } from 'node:http';
import { Readable } from 'node:stream';

// Explicit transport: never use global fetch / its environment-proxy dispatcher
// for the host's private Connect RPC credentials. Only literal loopback is valid.
const direct = new Agent({ keepAlive: true, maxSockets: 8, maxFreeSockets: 4, timeout: 15_000, proxyEnv: {} });

export function loopbackFetch(input, options = {}) {
  const url = new URL(input);
  if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) ||
      url.username || url.password || url.hash || options.method !== 'POST') {
    return Promise.reject(new Error('Invalid local RPC endpoint'));
  }
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers: options.headers, agent: direct, signal: options.signal }, response => {
      if (response.statusCode >= 300 && response.statusCode < 400) {
        response.destroy(); reject(new Error('Local RPC redirects are forbidden')); return;
      }
      const status = response.statusCode ?? 500;
      if (status === 204 || status === 304) response.resume();
      resolve(new Response(status === 204 || status === 304 ? null : Readable.toWeb(response), {
        status, headers: Object.entries(response.headers).flatMap(([key, value]) =>
          value === undefined ? [] : [[key, Array.isArray(value) ? value.join(', ') : value]]),
      }));
    });
    req.once('error', reject);
    req.end(options.body);
  });
}
