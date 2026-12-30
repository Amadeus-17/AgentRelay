import { open } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import path from 'node:path';
import type { Request, RequestHandler } from 'express';

const MAX_BYTES = 5 * 1024 * 1024;
const MAX_RULES_BYTES = 16 * 1024;
const reserved = new Set([2375, 2376, 4545, 4546, 4547, 5037, 9222, 9229]);
const mimeTypes = /^(?:text\/(?:html|plain|css|javascript)|application\/(?:javascript|json|manifest\+json|wasm)|image\/(?:png|jpeg|gif|bmp|svg\+xml|webp|avif|x-icon|vnd\.microsoft\.icon)|font\/(?:woff2?|ttf|otf))$/;

// Only a local administrator of the profile can opt a service into phone previews.
// One explicit origin per line. An optional path narrows that entry to one resource.
async function allowed(file: string, origin: string, resource: string): Promise<boolean> {
  const rules = await open(file, 'r').catch(() => null);
  if (!rules) return false;
  try {
    const stat = await rules.stat();
    if (!stat.isFile() || stat.size > MAX_RULES_BYTES) return false;
    const buffer = Buffer.alloc(stat.size + 1);
    if ((await rules.read(buffer, 0, buffer.length, 0)).bytesRead !== stat.size) return false;
    const exact = origin + resource.split('?')[0];
    return buffer.toString('utf8', 0, stat.size).split(/\r?\n/).some(line => {
      const rule = line.trim();
      return rule === origin || rule === exact;
    });
  } finally { await rules.close(); }
}

function parseTarget(body: unknown, blocked: number[]) {
  if (!body || typeof body !== 'object') return;
  const { origin, resource } = body as Record<string, unknown>;
  if (typeof origin !== 'string' || typeof resource !== 'string' || origin.length > 64 ||
      resource.length > 8192 || !/^\/(?!\/)/.test(resource) || /[^\x21-\x7e]|[#\\]/.test(resource)) return;
  const match = /^(https?):\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{3,4})$/.exec(origin);
  if (!match) return;
  const port = Number(match[3]);
  if (port < 1024 || port > 65535 || reserved.has(port) || blocked.includes(port)) return;
  const pathname = resource.split('?')[0]!;
  if (/%(?:2f|5c|25|00|0a|0d)/i.test(pathname) || /(?:^|\/)(?:\.|%2e){1,2}(?:\/|$)/i.test(pathname)) return;
  const hostname = match[2] === '[::1]' ? '::1' : '127.0.0.1';
  return { origin, resource, hostname, host: match[2] + ':' + port, port, secure: match[1] === 'https' };
}

type Page = { status: number; mime?: string; bytes?: Buffer };

// Never follow a redirect, resolve a supplied name, or forward caller headers/cookies.
// Buffer bounded responses so truncated streams cannot be executed as partial scripts.
function readPage(target: NonNullable<ReturnType<typeof parseTarget>>, signal: AbortSignal): Promise<Page> {
  return new Promise((resolve, reject) => {
    const request = target.secure ? httpsRequest : httpRequest;
    const upstream = request({
      hostname: target.hostname, port: target.port, path: target.resource, agent: false, method: 'GET', signal,
      ...(target.secure && target.host.startsWith('localhost:') ? { servername: 'localhost' } : {}),
      headers: { Host: target.host, 'Accept-Encoding': 'identity', Accept: '*/*' },
    }, response => {
      const status = response.statusCode ?? 502;
      const mime = (response.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      let size = 0;
      const chunks: Buffer[] = [];
      const stop = (code: number) => { resolve({ status: code }); response.destroy(); };
      response.on('error', reject);
      if (status !== 200) return stop(status === 404 ? 404 : 502);
      if (!mimeTypes.test(mime) || (response.headers['content-encoding'] ?? 'identity') !== 'identity') return stop(415);
      if (Number(response.headers['content-length']) > MAX_BYTES) return stop(413);
      response.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > MAX_BYTES) return stop(413);
        chunks.push(chunk);
      });
      response.on('end', () => {
        if (!response.complete) return resolve({ status: 502 });
        resolve({ status: 200, mime, bytes: Buffer.concat(chunks, size) });
      });
    });
    upstream.on('error', reject);
    upstream.end();
  });
}

export function phoneWebPreview(options: {
  dataDir: string;
  blockedPorts: number[];
  paired: (req: Request) => boolean;
}): RequestHandler {
  const file = path.join(options.dataDir, 'phone-web-previews.txt');
  let active = 0;
  return async (req, res) => {
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
    if (req.method !== 'POST' || !req.secure || !req.is('application/json') || req.headers.origin !== undefined ||
        !options.paired(req)) return res.status(403).end();
    const target = parseTarget(req.body, options.blockedPorts);
    if (!target) return res.status(400).end();
    if (active >= 12) return res.status(429).end();
    active++;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10_000);
    const close = () => controller.abort();
    res.once('close', close);
    try {
      if (!await allowed(file, target.origin, target.resource)) return res.status(403).end();
      if (controller.signal.aborted || !options.paired(req)) return res.status(401).end();
      const result = await readPage(target, controller.signal);
      if (!options.paired(req)) return res.status(401).end();
      if (!result.bytes || !result.mime) return res.status(result.status).end();
      res.setHeader('X-Relay-Preview-Type', result.mime);
      res.type('application/octet-stream').end(result.bytes);
    } catch {
      if (!res.destroyed) res.status(controller.signal.aborted ? 504 : 502).end();
    } finally {
      clearTimeout(timeout);
      res.off('close', close);
      active--;
    }
  };
}
