import type { Request } from 'express';
import { isIP, type Socket } from 'node:net';

export const relaySockets = new WeakSet<Socket>();

export function relayDenial(url = '/', upgrade = false, method = 'GET') {
  const path = url.split('?')[0]!;
  if (/^\/(?:deskduo(?:\/|$)|ws\/terminal|api\/(?:auth\/(?:setup|login)|remote-update|backend-update|automations))/i.test(path)) return 403;
  if (upgrade) return path === '/ws' ? 0 : 404;
  if (method === 'GET' && path === '/api/voice/status') return 0;
  if (method === 'POST' && (path === '/api/voice/transcribe' || path === '/api/voice/feedback')) return 0;
  if (method === 'GET' && path === '/api/notifications/recent') return 0;
  if (method === 'POST' && path === '/api/notifications/read') return 0;
  if ((method === 'GET' || method === 'POST') && /^\/api\/butler(?:\/(?:state|refresh|ask|confirm|cancel|config|clear))?$/.test(path)) return 0;
  if (method === 'GET' && /^\/api\/butler\/live2d\/(?:manifest|file\/.+)$/.test(path)) return 0;
  if (method === 'POST' && path === '/api/phone/web-preview') return 0;
  if (method === 'GET' && path === '/api/app/update/latest' || method === 'GET' && path === '/api/app/update/apk') return 0;
  if (/^\/api\/(?:auth\/(?:status|logout)|bootstrap|app\/(?:pair|renew)|health|permissions)$/.test(path)) return 0;
  return /^\/api\/(?:connections?|providers\/(?:antigravity|claude|chatgpt)|threads|thread\/(?:history|item|dock|open|around|outline|summary|timings)|metadata|history-item|file-preview|document-attachments|attachments|local-images?|local-usage|push|thread-dock)(?:\/|$)/.test(path) ? 0 : 404;
}

export function proxyTrust(value = process.env.TRUST_PROXY): false | string[] {
  if (value === '0') return false;
  // "1" historically meant every proxy. Keep local tunnel deployments working
  // while accepting forwarding headers only from explicitly trusted upstreams.
  return !value || value === '1' ? ['loopback'] : value.split(',').map(part => part.trim()).filter(Boolean);
}

export function localSetupRequest(req: Request): boolean {
  if (relaySockets.has(req.socket)) return false;
  const address = req.socket.remoteAddress?.replace(/^::ffff:/, '');
  return (address === '127.0.0.1' || address === '::1') &&
    !['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'cf-connecting-ip']
      .some(header => req.get(header) !== undefined);
}

export class LoginBudget {
  private attempts = new Map<string, { count: number; blockedUntil: number; lastAttempt: number }>();
  private pending = new Map<string, number>();
  private total = 0;
  private failures: number[] = [];

  begin(key: string, now = Date.now(), localRecovery = false): { retryAfter: number } | { finish: (valid: boolean) => void } {
    this.failures = this.failures.filter(at => now - at < 60_000);
    // Keep a direct local recovery slot; forwarded tunnel requests never qualify.
    if (!localRecovery && this.failures.length >= 30) {
      return { retryAfter: Math.max(1, Math.ceil((this.failures[0]! + 60_000 - now) / 1000)) };
    }
    for (const [id, value] of this.attempts) {
      if (now - value.lastAttempt > 10 * 60_000 && value.blockedUntil <= now) this.attempts.delete(id);
    }
    const previous = this.attempts.get(key);
    if (previous && previous.blockedUntil > now) {
      return { retryAfter: Math.ceil((previous.blockedUntil - now) / 1000) };
    }
    if (this.total >= (localRecovery ? 4 : 3) || (this.pending.get(key) ?? 0) >= 2 ||
      !previous && this.attempts.size >= 1000) return { retryAfter: 2 };
    this.total++;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    let finished = false;
    return { finish: valid => {
      if (finished) return;
      finished = true;
      this.total--;
      const pending = (this.pending.get(key) ?? 1) - 1;
      if (pending) this.pending.set(key, pending); else this.pending.delete(key);
      if (valid) { this.attempts.delete(key); return; }
      const at = Date.now();
      if (!localRecovery) this.failures.push(at);
      const entry = this.attempts.get(key) ?? { count: 0, blockedUntil: 0, lastAttempt: at };
      entry.count++;
      entry.lastAttempt = at;
      entry.blockedUntil = entry.count >= 5 ? at + Math.min(10 * 60_000, entry.count * 20_000) : 0;
      this.attempts.set(key, entry);
    } };
  }
}

export function validLastDrop(value: unknown): value is string {
  if (typeof value !== 'string' || !/^(?:fg|bg);[A-Za-z0-9_:-]{1,40};\d{1,7}s$/.test(value)) return false;
  // IPv6 literals can fit entirely inside the allowed reason alphabet.
  return !isIP(value.split(';')[1]!);
}
