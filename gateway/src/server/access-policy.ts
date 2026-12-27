import type { RequestHandler } from 'express';
import type { ClientRpcMethod } from '../shared/rpc-methods.js';

export type SessionScope = 'web' | 'mobile';

// Phone credentials authorize conversation operations, never host administration.
// Keep the allowlist explicit so new APIs cannot silently acquire phone access.
export function mobileApiAllowed(path: string, method = 'GET'): boolean {
  if (path === '/api/phone/web-preview') return method === 'POST';
  if (path === '/api/butler/status') return method === 'GET';
  if (['/api/butler/ask','/api/butler/vision','/api/butler/sync','/api/butler/clear'].includes(path)) return method === 'POST';
  if (method === 'POST' && ['/api/app/pair', '/api/app/renew', '/api/auth/logout', '/api/connection'].includes(path)) return true;
  if (method === 'GET' && ['/health', '/api/auth/status', '/api/bootstrap', '/api/app/routes',
    '/api/connection', '/api/status', '/api/connections', '/api/desktop/status', '/api/side-chat', '/api/local-image', '/api/permissions'].includes(path)) return true;
  if (/^\/api\/providers\/(?:antigravity|claude)(?:\/|$)/.test(path)) return ['GET', 'POST'].includes(method);
  if (method === 'GET' && /^\/api\/(?:thread|threads|metadata|local-usage|file-preview)(?:\/|$)/.test(path)) return true;
  if (method === 'POST' && /^\/api\/attachments(?:\/|$)/.test(path)) return true;
  return false;
}

/** Dedicated LAN/Tailnet listeners do not expose the administrative website. */
export const phoneApiBoundary: RequestHandler = (req, res, next) => {
  if (!mobileApiAllowed(req.path, req.method)) { res.status(403).json({ error: '此入口仅供已配对手机使用。' }); return; }
  next();
};

const mobileMethods = new Set<ClientRpcMethod>([
  'thread/list', 'thread/loaded/list', 'thread/read', 'thread/start', 'thread/unsubscribe',
  'thread/resume', 'thread/turns/list', 'thread/items/list', 'thread/items/read', 'thread/attachment/list',
  'thread/name/set', 'thread/archive', 'thread/unarchive', 'thread/settings/update',
  'thread/goal/get', 'thread/goal/set', 'thread/goal/clear', 'thread/compact/start', 'thread/fork', 'thread/revert',
  'thread/queue/list', 'thread/queue/add', 'thread/queue/update', 'thread/queue/delete', 'thread/queue/start',
  'review/start', 'skills/list', 'collaborationMode/list', 'turn/start', 'turn/steer', 'turn/interrupt',
  'model/list', 'permissionProfile/list', 'project/list', 'project/read',
  'getAuthStatus', 'account/read', 'account/rateLimits/read',
  'provider/antigravity/send',
  'provider/antigravity/queue/update',
  'provider/antigravity/stopNext',
  'provider/antigravity/create',
  'provider/antigravity/control/submit',
  'provider/antigravity/operation/get',
  'provider/antigravity/control/operation/get',
  'provider/claude/create',
  'provider/claude/send',
  'provider/claude/stop',
  'provider/claude/respond',
  'provider/claude/desktop',
  'provider/claude/release',
  'provider/claude/operation/get',
]);
export function rpcAllowedForScope(scope: SessionScope, method: ClientRpcMethod): boolean {
  return scope === 'web' || mobileMethods.has(method);
}
