import { describe, expect, it } from 'vitest';
import { assertLocalPath, sensitiveFilePath } from './file-access.js';
import { allowedPushEndpoint, publicPushAddress } from './push-endpoint.js';

describe('file-access policy', () => {
  it('blocks UNC, device, and scheme paths', () => {
    for (const bad of ['\\\\server\\share\\a.txt', '//server/share/a.txt', 'file:///C:/a.txt', 'https://example.com/a', 'C:\\dir\\CON.txt']) {
      expect(() => assertLocalPath(bad)).toThrow();
    }
  });

  it('flags credential files while allowing normal Antigravity brain artifacts', () => {
    expect(sensitiveFilePath('C:\\Users\\alice\\.ssh\\id_rsa')).toBe(true);
    expect(sensitiveFilePath('D:\\project\\.env.local')).toBe(true);
    expect(sensitiveFilePath('D:\\project\\gateway\\data\\auth.json')).toBe(true);
    expect(sensitiveFilePath('C:\\Users\\alice\\.codex\\oauth_tokens.json')).toBe(true);
    expect(sensitiveFilePath('C:\\Users\\alice\\.gemini\\antigravity\\brain\\abc\\report.md')).toBe(false);
    expect(sensitiveFilePath('D:\\project\\gateway\\data\\mobile-uploads\\pic.png', true)).toBe(false);
  });
});

describe('push-endpoint SSRF guard', () => {
  it('allows only known web push providers over HTTPS 443', () => {
    expect(allowedPushEndpoint('https://fcm.googleapis.com/fcm/send/abc')).toBe(true);
    expect(allowedPushEndpoint('https://web.push.apple.com/Q123')).toBe(true);
    expect(allowedPushEndpoint('https://wns2-bl2p.notify.windows.com/w/?token=1')).toBe(true);
    expect(allowedPushEndpoint('https://evil.example.com/push')).toBe(false);
    expect(allowedPushEndpoint('http://fcm.googleapis.com/fcm/send/abc')).toBe(false);
    expect(allowedPushEndpoint('https://fcm.googleapis.com:8443/fcm/send/abc')).toBe(false);
  });

  it('rejects private and loopback IP addresses', () => {
    expect(publicPushAddress('127.0.0.1')).toBe(false);
    expect(publicPushAddress('10.0.0.5')).toBe(false);
    expect(publicPushAddress('192.168.1.10')).toBe(false);
    expect(publicPushAddress('169.254.169.254')).toBe(false);
    expect(publicPushAddress('::1')).toBe(false);
    expect(publicPushAddress('142.250.190.46')).toBe(true);
    expect(publicPushAddress('2606:4700:4700::1111')).toBe(true);
  });
});
