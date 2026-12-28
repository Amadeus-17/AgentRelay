export type ButlerRouteMethod = 'GET' | 'POST';
export type ButlerBodyLimit = '16kb' | '64kb' | '8mb';
export type ButlerBusySlot = 'sync' | 'verify' | 'ask' | 'mutation';

export interface ButlerRoutePolicyEntry {
  readonly method: ButlerRouteMethod;
  readonly path: string;
  readonly fullPath: string;
  readonly readOnly: boolean;
  readonly bodyLimit?: ButlerBodyLimit;
  readonly timeoutMs?: number;
  readonly busySlot?: ButlerBusySlot;
}

export const BUTLER_MOUNT_PREFIX = '/api/butler';

/**
 * Single source of truth for all currently implemented Butler HTTP routes.
 * Consumed by both access-policy.ts (outer phone/mobile allowlists) and
 * butler/router.ts (route registration, body limits, timeouts, busy slots)
 * so the allowlist and router can never drift.
 */
export const BUTLER_ROUTE_POLICY: readonly ButlerRoutePolicyEntry[] = Object.freeze([
  Object.freeze({
    method: 'GET',
    path: '/status',
    fullPath: '/api/butler/status',
    readOnly: true,
  }),
  Object.freeze({
    method: 'POST',
    path: '/verify',
    fullPath: '/api/butler/verify',
    readOnly: true,
    bodyLimit: '64kb',
    timeoutMs: 15_000,
    busySlot: 'verify',
  }),
  Object.freeze({
    method: 'POST',
    path: '/sync',
    fullPath: '/api/butler/sync',
    readOnly: true,
    bodyLimit: '64kb',
    timeoutMs: 25_000,
    busySlot: 'sync',
  }),
  Object.freeze({
    method: 'POST',
    path: '/ask',
    fullPath: '/api/butler/ask',
    readOnly: false,
    bodyLimit: '64kb',
    timeoutMs: 85_000,
    busySlot: 'ask',
  }),
  Object.freeze({
    method: 'POST',
    path: '/vision',
    fullPath: '/api/butler/vision',
    readOnly: false,
    bodyLimit: '8mb',
    timeoutMs: 85_000,
    busySlot: 'ask',
  }),
  Object.freeze({
    method: 'POST',
    path: '/clear',
    fullPath: '/api/butler/clear',
    readOnly: false,
    bodyLimit: '64kb',
  }),
  Object.freeze({
    method: 'GET',
    path: '/memory',
    fullPath: '/api/butler/memory',
    readOnly: true,
  }),
  Object.freeze({
    method: 'POST',
    path: '/memory/alias',
    fullPath: '/api/butler/memory/alias',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 15_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'POST',
    path: '/memory/fact',
    fullPath: '/api/butler/memory/fact',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'POST',
    path: '/memory/clear',
    fullPath: '/api/butler/memory/clear',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'GET',
    path: '/radar',
    fullPath: '/api/butler/radar',
    readOnly: true,
    timeoutMs: 15_000,
  }),
  Object.freeze({
    method: 'POST',
    path: '/watch',
    fullPath: '/api/butler/watch',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 15_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'POST',
    path: '/watch/remove',
    fullPath: '/api/butler/watch/remove',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'POST',
    path: '/watch/ack',
    fullPath: '/api/butler/watch/ack',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'POST',
    path: '/watch/mute',
    fullPath: '/api/butler/watch/mute',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
  Object.freeze({
    method: 'GET',
    path: '/tasks',
    fullPath: '/api/butler/tasks',
    readOnly: true,
    timeoutMs: 15_000,
  }),
  Object.freeze({
    method: 'POST',
    path: '/tasks/cancel',
    fullPath: '/api/butler/tasks/cancel',
    readOnly: false,
    bodyLimit: '16kb',
    timeoutMs: 10_000,
    busySlot: 'mutation',
  }),
]);

const ALLOWED_METHODS_BY_FULL_PATH = new Map<string, Set<ButlerRouteMethod>>();
for (const entry of BUTLER_ROUTE_POLICY) {
  let methods = ALLOWED_METHODS_BY_FULL_PATH.get(entry.fullPath);
  if (!methods) {
    methods = new Set<ButlerRouteMethod>();
    ALLOWED_METHODS_BY_FULL_PATH.set(entry.fullPath, methods);
  }
  methods.add(entry.method);
}

/**
 * Strict exact-match allowlist check for Butler API paths and uppercase HTTP methods.
 * Returns false for any unknown/unregistered path, traversal, query suffix, or wrong method.
 */
export function butlerApiAllowed(path: string, method = 'GET'): boolean {
  const allowedMethods = ALLOWED_METHODS_BY_FULL_PATH.get(path);
  if (!allowedMethods) return false;
  return allowedMethods.has(method.toUpperCase() as ButlerRouteMethod);
}

export function findButlerRoutePolicy(path: string, method = 'GET'): ButlerRoutePolicyEntry | undefined {
  const upper = method.toUpperCase();
  return BUTLER_ROUTE_POLICY.find(entry => entry.path === path && entry.method === upper);
}
