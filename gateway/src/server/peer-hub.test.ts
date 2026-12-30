import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPeerHub } from './peer-hub.js';
import { MetadataReader } from './bootstrap.js';
import { EventJournal, isBackgroundSuppressed } from './event-journal.js';
import { EphemeralChats } from './ephemeral-chats.js';
import { QuestionTracker } from './question-tracker.js';
import { SessionConnections } from './session-connections.js';
import { appKeyForDevice, listDeviceSessions, registeredAppKey, registerSession, revokeDeviceSession, sessionId } from './session-store.js';
import type { ClientMessage, ServerMessage } from '../shared/protocol.js';
import type { RemotePeer } from './http-connections.js';
import { ActionLedger } from './action-ledger.js';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const sessions: SessionConnections[] = [];
const directories: string[] = [];
afterEach(async () => {
  sessions.splice(0).forEach(session => session.dispose());
  for (const directory of directories.splice(0)) await fs.rm(directory, { recursive: true, force: true });
});
function fixture(actionLedger?: ActionLedger, desktopStatus: 'ready' | 'offline' = 'ready',
  deviceAccess?: (appKey: string) => 'full' | 'readonly' | 'paused') {
  const ensureStarted = vi.fn(async () => {});
  const native = vi.fn(async (_method: string, _params: unknown): Promise<unknown> => ({}));
  const sessionConnections = new SessionConnections();
  sessions.push(sessionConnections);
  const eventJournal = new EventJournal();
  const ephemeralChats = new EphemeralChats<RemotePeer>(vi.fn());
  const pendingRequests: Array<{ requestId: string; method: string; params: unknown }> = [];
  const respondToServerRequest = vi.fn(async () => {});
  const metadataReader = new MetadataReader(native);
  const hub = createPeerHub({
    codexBridge: { getBinary: () => 'synthetic', getStatus: () => desktopStatus, ensureStarted,
      getPendingServerRequests: () => pendingRequests, respondToServerRequest },
    eventJournal, questionTracker: new QuestionTracker(), metadataReader,
    ...(deviceAccess ? { deviceAccess } : {}),
    workspaceSnapshots: { action: vi.fn() }, ephemeralChats,
    pushNotifications: { watch: vi.fn() }, queueDispatcher: { track: vi.fn() }, sessionConnections,
    ...(actionLedger ? { actionLedger } : {})
  });
  const peer = () => {
    const received: ServerMessage[] = [];
    const socket: RemotePeer = { readyState: 1, bufferedAmount: 0,
      send: raw => received.push(JSON.parse(raw)), close: vi.fn() };
    return { socket, received };
  };
  const send = (socket: RemotePeer, message: ClientMessage) => hub.handleClientMessage(socket, JSON.stringify(message));
  return { ...hub, ensureStarted, native, peer, send, eventJournal, ephemeralChats, pendingRequests, respondToServerRequest, metadataReader };
}
it('isolates handovers, counts each affected phone once, and enforces changed rights on already-open peers', async () => {
  const a = 'a'.repeat(64), b = 'b'.repeat(64);
  let role: 'readonly' | 'paused' | 'full' = 'full';
  const hub = fixture(undefined, 'ready', key => key === a ? role : 'full');
  const phone = hub.peer(), handover = hub.peer(), sibling = hub.peer(), web = hub.peer();
  hub.connectClient(phone.socket, () => true, 'mobile', { sid:'old', appKey:a, transport:'Tailscale', remoteIp:'100.64.0.1' });
  hub.connectClient(handover.socket, () => true, 'mobile', { sid:'renewed', appKey:a, transport:'局域网' });
  hub.connectClient(sibling.socket, () => true, 'mobile', { sid:'sibling', appKey:b, transport:'局域网' });
  hub.connectClient(web.socket, () => true, 'web', { sid:'web' });
  expect(hub.affectedDevices(true, true)).toBe(2);
  expect(hub.affectedDevices(false, true)).toBe(1);
  expect(hub.affectedDevices(true, false)).toBe(2);
  expect(hub.tailnetPeers()).toEqual(new Map([[a,'100.64.0.1']]));
  role = 'readonly';
  for (const method of ['turn/start','provider/antigravity/send','provider/claude/respond'] as const) {
    await hub.send(phone.socket, {type:'rpc', id:method, method, params:{}});
    expect(phone.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
  }
  await hub.send(handover.socket,{type:'server.request.respond',requestId:'r',result:{}});
  expect(handover.received.at(-1)).toMatchObject({ type:'server.request.failed' });
  expect(hub.native).not.toHaveBeenCalled();
  expect(hub.respondToServerRequest).not.toHaveBeenCalled();
  await hub.send(sibling.socket,{type:'server.request.respond',requestId:'s',result:{}});
  expect(hub.respondToServerRequest).toHaveBeenCalledOnce();
  role = 'paused';
  hub.pauseDevice(a);
  for (const peer of [phone, handover]) expect(peer.socket.close).toHaveBeenCalledWith(1013, 'Device paused');
  for (const peer of [web, sibling]) expect(peer.socket.close).not.toHaveBeenCalled();
});

it('matches authorized phones across renewal, background, stale peers and revocation without reporting every device online', async () => {
  const hub = fixture();
  const first = hub.peer(), second = hub.peer(), browser = hub.peer(), anonymous = hub.peer();
  const key = 'a'.repeat(64), other = 'b'.repeat(64);
  let valid = true;
  hub.connectClient(browser.socket, () => true, 'web', { sid: 'browser', appKey: key });
  hub.connectClient(anonymous.socket, () => true, 'mobile');
  expect(hub.connectedDevice(sessionId('mobile-2'), key)).toBe(false);
  expect(hub.connectedDevice(sessionId('browser'))).toBe(true);
  hub.connectClient(first.socket, () => valid, 'mobile', { sid: 'mobile-1', appKey: key });
  await hub.send(first.socket, { type: 'thread.watch', threadId: null, background: true });
  expect(hub.connectedDevice(sessionId('mobile-2'), key)).toBe(true);
  expect(hub.connectedDevice(sessionId('mobile-1'), other)).toBe(false);
  expect(hub.connectedDevice(sessionId('mobile-1'))).toBe(true);
  expect(hub.connectedDevice(sessionId('unrelated'))).toBe(false);
  hub.connectClient(second.socket, () => valid, 'mobile', { sid: 'mobile-2', appKey: key });
  hub.disconnectClient(first.socket);
  expect(hub.connectedDevice(sessionId('mobile-1'), key)).toBe(true);
  expect(hub.connectedDevice(sessionId('mobile-1'))).toBe(false);
  valid = false;
  sessions.at(-1)!.recheck();
  expect(hub.connectedDevice(sessionId('mobile-2'), key)).toBe(false);
  expect(hub.getConnectionSummary()).toMatchObject({ total: 2, mobile: 1, web: 1 });
  expect(second.socket.close).toHaveBeenCalledWith(1008, 'Authentication expired');
  hub.disconnectClient(browser.socket);
  expect(hub.connectedDevice(sessionId('browser'))).toBe(false);
  const closed = { ...hub.peer().socket, readyState: 3 };
  hub.connectClient(closed, () => true, 'mobile', { sid: 'mobile-3', appKey: key });
  expect(hub.connectedDevice(sessionId('mobile-3'), key)).toBe(false);
});

it('reports the authenticated socket transport during handover without guessing from listener status', () => {
  const hub=fixture(), lan=hub.peer(), tail=hub.peer(), other=hub.peer();
  const key='a'.repeat(64), id=sessionId('mobile');
  expect(hub.devicePresence(id,key)).toEqual({connected:false});
  hub.connectClient(lan.socket,()=>true,'mobile',{sid:'mobile',appKey:key,transport:'局域网'});
  hub.connectClient(other.socket,()=>true,'mobile',{sid:'other',appKey:'b'.repeat(64),transport:'Tailscale'});
  expect(hub.devicePresence(id,key)).toEqual({connected:true,transport:'局域网'});
  hub.connectClient(tail.socket,()=>true,'mobile',{sid:'renewed',appKey:key,transport:'Tailscale'});
  expect(hub.devicePresence(id,key)).toEqual({connected:true,transport:'Tailscale'});
  const relayPeer = hub.peer();
  hub.connectClient(relayPeer.socket,()=>true,'mobile',{sid:'relay',appKey:key,transport:'自建中继',relayNodeName:'HK-Relay'});
  expect(hub.devicePresence(id,key)).toEqual({connected:true,transport:'自建中继',path:'relay',relayRegion:'HK-Relay'});
  expect(hub.affectedDevices(false,false,true)).toBe(1);
  hub.disconnectClient(relayPeer.socket);
  hub.disconnectClient(tail.socket);
  expect(hub.devicePresence(id,key)).toEqual({connected:true,transport:'局域网'});
  hub.disconnectClient(lan.socket);
  expect(hub.devicePresence(id,key)).toEqual({connected:false});
});

it('keeps the same physical phone online if the visible registration has a renewed session id', async () => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'desktop-presence-'));
  directories.push(dataDir);
  const hub = fixture(), phone = hub.peer();
  const appKey = 'a'.repeat(64), secondApp = 'b'.repeat(64);
  const now = Math.floor(Date.now() / 1000);
  for (const [sid, key] of [['first', appKey], ['renewed', appKey], ['other', secondApp]] as const) {
    registerSession(dataDir, sid, now, now + 3600, 'generation', undefined, key);
  }
  const seen = (sid: string) => hub.connectedDevice(sessionId(sid), appKeyForDevice(dataDir, sessionId(sid)));
  const isAllowed = () => listDeviceSessions(dataDir, 'generation').some(d => d.id === sessionId('first'));
  hub.connectClient(phone.socket, isAllowed, 'mobile', {sid:'first',appKey:registeredAppKey(dataDir,'first')!});
  expect(seen('first')).toBe(true);
  expect(seen('renewed')).toBe(true);
  expect(seen('other')).toBe(false);
  revokeDeviceSession(dataDir,sessionId('first'));
  sessions.at(-1)!.recheck();
  expect(seen('renewed')).toBe(false);
  expect(hub.getConnectionSummary().mobile).toBe(0);
});

it('checks an offline desktop on foreground mobile resume without holding sync or sending a user request', async () => {
  const hub = fixture(undefined, 'offline');
  const phone = hub.peer();
  hub.connectClient(phone.socket, undefined, 'mobile');
  const resume = { type: 'sync.resume' as const, threadId: null, epoch: null, after: 0 };
  await hub.send(phone.socket, { ...resume, background: true });
  expect(hub.ensureStarted).not.toHaveBeenCalled();
  hub.ensureStarted.mockImplementationOnce(() => new Promise<void>(() => {}));
  await hub.send(phone.socket, resume);
  expect(hub.ensureStarted).toHaveBeenCalledOnce();
  expect(phone.received.at(-1)).toMatchObject({ type: 'sync.ready' });
  expect(hub.native).not.toHaveBeenCalled();
  const healthy = fixture();
  const peer = healthy.peer();
  healthy.connectClient(peer.socket, undefined, 'mobile');
  await healthy.send(peer.socket, resume);
  expect(healthy.ensureStarted).not.toHaveBeenCalled();
});

describe('mobile Codex reasoning choices', () => {
  const start = (options: Record<string, unknown>): ClientMessage => ({
    type: 'rpc', method: 'turn/start', id: 'synthetic',
    params: { threadId: 'chat', clientUserMessageId: 'msg', input: [{ type: 'text', text: 'hello' }], ...options },
  });
  const turn = { turn: { id: 'accepted' } };
  const newer = { reasoningEffort: 'next-level' };
  const persistent = { reasoningEffort: 'persistent' };
  const model = { model: 'astra', supportedReasoningEfforts: [persistent, newer] };

  it('forwards inherited, legacy and persistent selections without a catalog round trip', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket, undefined, 'mobile');
    hub.native.mockResolvedValue(turn);
    const options = [{}, { effort: null }, { effort: 'ultra' }, { effort: 'persistent' }, { model: 'astra', effort: 'persistent' }];
    for (const choice of options) {
      await hub.send(peer.socket, start(choice));
      expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.result', result: turn });
    }
    expect(hub.native.mock.calls).toEqual(options.map(choice => ['turn/start', (start(choice) as { params: unknown }).params]));
  });

  it('reads a full visible catalog once for unknown efforts and respects per-model locks', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket, undefined, 'mobile');
    hub.native.mockResolvedValueOnce({ data: [
      { ...model, model: 'hidden', hidden: true },
      { ...model, model: 'model-locked', isLocked: true },
      { model: 'older', supportedReasoningEfforts: [{ reasoningEffort: 'ultra' }] },
      { model: 'locked', supportedReasoningEfforts: [{ ...newer, isLocked: true }, { ...persistent, locked: true }] },
    ], nextCursor: 'more' }).mockResolvedValueOnce({ data: [model], nextCursor: null }).mockResolvedValue(turn);
    await hub.send(peer.socket, start({ effort: 'next-level', model: 'astra' }));
    await hub.send(peer.socket, start({ effort: 'persistent' }));
    await hub.send(peer.socket, start({ effort: 'next-level' }));
    expect(hub.native.mock.calls.map(call => call[0])).toEqual(['model/list', 'model/list', 'turn/start', 'turn/start', 'turn/start']);
    expect(hub.native.mock.calls[1]?.[1]).toMatchObject({ includeHidden: false, cursor: 'more' });
    for (const selection of ['hidden', 'model-locked', 'older', 'locked', 'unknown']) {
      for (const effort of ['next-level', 'persistent']) {
        await hub.send(peer.socket, start({ model: selection, effort }));
        expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
      }
    }
    await hub.send(peer.socket, start({ effort: 'unlisted' }));
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003 } });
    expect(hub.native).toHaveBeenCalledTimes(5);
  });

  it('rejects invalid input before lookup and never submits on a partial catalog or lookup failure', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket, undefined, 'mobile');
    await hub.send(peer.socket, start({ effort: 'next-level', sandboxPolicy: 'invalid' }));
    await hub.send(peer.socket, start({ effort: 'invalid value' }));
    expect(hub.native).not.toHaveBeenCalled();
    hub.native.mockResolvedValueOnce({ data: [model], nextCursor: 'next' }).mockRejectedValueOnce(new Error('timeout'));
    await hub.send(peer.socket, start({ effort: 'next-level' }));
    expect(hub.native.mock.calls.map(call => call[0])).toEqual(['model/list', 'model/list']);
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32003, message: expect.stringContaining('没有发出') } });
    expect(hub.metadataReader.cachedModels()).toBeUndefined();
  });

  it('rechecks authorization if a dynamic effort needs an asynchronous lookup', async () => {
    const hub = fixture(), peer = hub.peer();
    let allowed = true;
    hub.connectClient(peer.socket, () => allowed, 'mobile');
    hub.native.mockImplementationOnce(async () => { allowed = false; return { data: [model] }; });
    await hub.send(peer.socket, start({ effort: 'next-level' }));
    expect(hub.native.mock.calls.map(call => call[0])).toEqual(['model/list']);
    expect(peer.socket.close).toHaveBeenCalledWith(1008, 'Authentication expired');
  });
});

describe('shared realtime peer policy', () => {
  it('restores current Desktop status after a missed mobile recovery', async () => {
    const hub = fixture(), mobile = hub.peer();
    hub.connectClient(mobile.socket, undefined, 'mobile');
    hub.broadcast({ type: 'bridge.status', status: 'offline' });
    await hub.send(mobile.socket, { type: 'sync.resume', threadId: null, epoch: null, after: 0 });
    expect(mobile.received.at(-4)).toMatchObject({ type: 'bridge.status', status: 'ready' });
    expect(mobile.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: false });
  });

  it.each([[1, 60 * 1024], [140, 8]])('bounds mobile foreground replay (%i frames of %i bytes)', async (count, bytes) => {
    const hub = fixture();
    const mobile = hub.peer();
    const web = hub.peer();
    hub.connectClient(mobile.socket, undefined, 'mobile');
    hub.connectClient(web.socket, undefined, 'web');
    for (let i = 0; i < count; i++) {
      hub.broadcast({ type: 'event', method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'a'.repeat(bytes) } });
    }
    hub.pendingRequests.push({ requestId: 'still-active', method: 'item/fileChange/requestApproval', params: { threadId: 't' } });
    const resume = { type: 'sync.resume' as const, threadId: 't', epoch: hub.eventJournal.epoch, after: 0 };
    await hub.send(mobile.socket, resume);
    expect(mobile.received.filter(m => m.type === 'event')).toHaveLength(0);
    expect(mobile.received.at(-2)).toMatchObject({ type: 'server.request.snapshot', requests: hub.pendingRequests });
    expect(mobile.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: false, sequence: count });
    await hub.send(web.socket, resume);
    expect(web.received.filter(m => m.type === 'event')).toHaveLength(count);
    expect(web.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: true });
    hub.broadcast({ type: 'event', method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'next' } });
    expect(mobile.received.at(-1)).toMatchObject({ type: 'event', sequence: count + 1 });
    await hub.send(mobile.socket, { ...resume, after: count });
    expect(mobile.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: true, sequence: count + 1 });
    await hub.send(mobile.socket, { ...resume, background: true });
    expect(mobile.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: true });
    expect(mobile.socket.close).not.toHaveBeenCalled();
  });
  it('closes a targeted peer before a result can exceed the bounded buffer', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    Object.defineProperty(peer.socket, 'bufferedAmount', { value: 9 * 1024 * 1024 });
    const close = vi.spyOn(peer.socket, 'close');
    await hub.send(peer.socket, { type: 'ping' });
    expect(close).toHaveBeenCalledWith(1013, expect.stringContaining('congested'));
  });
  it('delivers a healthy 3 MiB response and reports oversize results without reconnect loops', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    hub.native.mockResolvedValueOnce({ value: 'x'.repeat(3 * 1024 * 1024) });
    await hub.send(peer.socket, { type: 'rpc', id: 'large', method: 'thread/read', params: { threadId: 'large' } });
    expect(peer.received.at(-1)?.type).toBe('rpc.result');
    hub.native.mockResolvedValueOnce({ value: 'x'.repeat(5 * 1024 * 1024) });
    await hub.send(peer.socket, { type: 'rpc', id: 'too-large', method: 'thread/read', params: { threadId: 'huge' } });
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', id: 'too-large', error: { code: -32004, message: expect.stringContaining('可能已执行') } });
    expect(peer.socket.close).not.toHaveBeenCalled();
  });
  it('blocks approval replies until a complete bounded snapshot is delivered', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.pendingRequests.push({ requestId: 'approval', method: 'item/commandExecution/requestApproval', params: { command: 'x'.repeat(5 * 1024 * 1024) } });
    hub.connectClient(peer.socket);
    expect(peer.received.at(-1)).toMatchObject({ type: 'error', error: { code: 'APPROVAL_SNAPSHOT_TOO_LARGE' } });
    await hub.send(peer.socket, { type: 'server.request.respond', requestId: 'approval', result: { decision: 'accept' } });
    expect(hub.respondToServerRequest).not.toHaveBeenCalled();
    expect(peer.received.at(-1)?.type).toBe('server.request.failed');
    hub.pendingRequests[0]!.params = { command: 'synthetic small approval' };
    await hub.send(peer.socket, { type: 'sync.resume', epoch: null, after: 0, threadId: 'main' });
    await hub.send(peer.socket, { type: 'server.request.respond', requestId: 'approval', result: { decision: 'accept' } });
    expect(hub.respondToServerRequest).toHaveBeenCalledTimes(1);
    expect(peer.socket.close).not.toHaveBeenCalled();
  });
  it('requires write identities and returns cached confirmations without duplicate native or ephemeral input', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'remote-peer-actions-'));
    directories.push(directory);
    const hub = fixture(new ActionLedger(directory)), peer = hub.peer();
    hub.connectClient(peer.socket);
    const params = { threadId: 'remote-side', clientUserMessageId: 'first-message',
      input: [{ type: 'text', text: 'Synthetic input' }] };
    await hub.send(peer.socket, { type: 'rpc', id: 'missing', method: 'turn/start', params });
    expect(hub.native).not.toHaveBeenCalled();
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', error: { code: -32001 } });
    hub.ephemeralChats.adopt('remote-side', peer.socket);
    hub.native.mockResolvedValue({ turn: { id: 'turn-one' } });
    const record = vi.spyOn(hub.ephemeralChats, 'recordInput');
    const actionId = crypto.randomUUID();
    await hub.send(peer.socket, { type: 'rpc', id: 'first', method: 'turn/start', params, actionId });
    await hub.send(peer.socket, { type: 'rpc', id: 'retry', method: 'turn/start', actionId,
      params: { ...params, clientUserMessageId: 'new-random-message-id' } });
    expect(hub.native).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledTimes(1);
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.result', result: { turn: { id: 'turn-one' } } });
  });
  it('keeps a previously registered Remote-owned ephemeral thread in reconnect memory', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    hub.ephemeralChats.adopt('remote-side', peer.socket);
    hub.native.mockResolvedValueOnce({ thread: { id: 'remote-side', ephemeral: true,
      threadSource: 'codex_remote', turns: [{ id: 'turn', status: 'inProgress', startedAt: 10,
        items: [{ id: 'answer', type: 'agentMessage', text: 'Synchronized' }] }] } });
    await hub.send(peer.socket, { type: 'rpc', id: 'read-side', method: 'thread/read',
      params: { threadId: 'remote-side', includeTurns: true } });
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.result', id: 'read-side' });
    expect(hub.ephemeralChats.snapshot('remote-side')).toMatchObject({
      activeTurnId: 'turn',
      items: [{ id: 'answer', turnId: 'turn', text: 'Synchronized' }]
    });
  });

  it('does not claim an unrelated Desktop ephemeral thread from a read', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    hub.native.mockResolvedValueOnce({ thread: { id: 'desktop-ephemeral', ephemeral: true,
      threadSource: 'desktop', turns: [] } });
    await hub.send(peer.socket, { type: 'rpc', id: 'read-side', method: 'thread/read',
      params: { threadId: 'desktop-ephemeral', includeTurns: true } });
    expect(hub.ephemeralChats.snapshot('desktop-ephemeral')).toBeNull();
  });

  it('does not transfer a Remote side-chat lifetime to another read-only client', async () => {
    const hub = fixture(), owner = hub.peer(), reader = hub.peer();
    hub.connectClient(owner.socket);
    hub.connectClient(reader.socket);
    hub.ephemeralChats.add('side', owner.socket);
    const adopt = vi.spyOn(hub.ephemeralChats, 'adopt');
    hub.native.mockResolvedValueOnce({ thread: { id: 'side', ephemeral: true,
      threadSource: 'codex_remote', turns: [] } });
    await hub.send(reader.socket, { type: 'rpc', id: 'read-side', method: 'thread/read',
      params: { threadId: 'side', includeTurns: true } });
    expect(adopt).not.toHaveBeenCalled();
    expect(hub.ephemeralChats.snapshot('side')).not.toBeNull();
  });

  it('never takes ownership of a Desktop-managed side conversation', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    hub.native.mockResolvedValueOnce({ thread: { id: 'desktop-side', ephemeral: true,
      threadSource: 'side_chat', turns: [] } });
    await hub.send(peer.socket, { type: 'rpc', id: 'read-side', method: 'thread/read',
      params: { threadId: 'desktop-side', includeTurns: true } });
    expect(hub.ephemeralChats.snapshot('desktop-side')).toBeNull();
  });

  it('rejects malformed client structures without rejecting the handler or breaking a healthy peer', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    const malformed = ['{', 'null', '[]', '42', '{"type":"unknown"}',
      '{"type":"thread.watch","threadId":null,"additionalThreadIds":42}',
      JSON.stringify({ type: 'thread.watch', threadId: 'main', additionalThreadIds: Array(101).fill('side') }),
      '{"type":"sync.resume","threadId":null,"epoch":null,"after":-1}',
      '{"type":"rpc","id":"x","method":"not/allowed"}'];
    for (const raw of malformed) {
      await expect(hub.handleClientMessage(peer.socket, raw)).resolves.toBeUndefined();
      expect(peer.received.at(-1)).toMatchObject({ type: 'error' });
    }
    expect(hub.native).not.toHaveBeenCalled();
    await hub.send(peer.socket, { type: 'ping' });
    expect(peer.received.at(-1)).toMatchObject({ type: 'pong' });
  });
  it('isolates unexpected service failures and socket delivery errors', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    vi.spyOn(hub.eventJournal, 'resume').mockImplementation(() => { throw new Error('Synthetic service failure'); });
    await expect(hub.send(peer.socket, { type: 'sync.resume', epoch: null, after: 0, threadId: null }))
      .resolves.toBeUndefined();
    expect(peer.received.at(-1)).toMatchObject({ type: 'error' });
    peer.socket.send = () => { throw new Error('Synthetic closed socket'); };
    await expect(hub.send(peer.socket, { type: 'ping' })).resolves.toBeUndefined();
    expect(peer.socket.close).toHaveBeenCalled();
  });
  it('filters watched events equally for both transports and replays only the subscribed journal', async () => {
    const hub = fixture(), ws = hub.peer(), http = hub.peer(), unsynced = hub.peer();
    for (const peer of [ws, http, unsynced]) hub.connectClient(peer.socket);
    await hub.send(ws.socket, { type: 'thread.watch', threadId: 'main', additionalThreadIds: ['side'] });
    await hub.send(http.socket, { type: 'thread.watch', threadId: 'main', additionalThreadIds: ['side'] });
    for (const threadId of ['main', 'side', 'other']) hub.broadcast({
      type: 'event', method: 'item/agentMessage/delta', params: { threadId, delta: threadId }
    });
    expect(ws.received.filter(message => message.type === 'event')).toEqual(
      http.received.filter(message => message.type === 'event'));
    expect(ws.received.filter(message => message.type === 'event')).toHaveLength(2);
    expect(unsynced.received.some(message => message.type === 'event')).toBe(false);
    const resumed = hub.peer();
    hub.connectClient(resumed.socket);
    await hub.send(resumed.socket, { type: 'sync.resume', epoch: hub.eventJournal.epoch,
      after: 0, threadId: 'side' });
    expect(resumed.received.filter(message => message.type === 'event')).toMatchObject([
      { params: { threadId: 'side' } }
    ]);
    expect(resumed.received.at(-1)).toMatchObject({ type: 'sync.ready', resumed: true, sequence: 3 });
    expect(hub.native).not.toHaveBeenCalled();
  });
  it('preserves native action failures without retrying or breaking the peer', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    hub.native.mockRejectedValueOnce(Object.assign(new Error('Native rate limit'), {
      code: -32000, data: { error: { message: 'Native rate limit',
        codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } } } }
    }));
    await hub.send(peer.socket, { type: 'rpc', id: 'action', method: 'turn/start', params: { threadId: 'main' } });
    expect(hub.native).toHaveBeenCalledTimes(1);
    expect(peer.received.at(-1)).toMatchObject({ type: 'rpc.error', id: 'action',
      error: { code: -32000, message: 'Native rate limit' } });
    await hub.send(peer.socket, { type: 'ping' });
    expect(peer.received.at(-1)).toMatchObject({ type: 'pong' });
    expect(peer.socket.close).not.toHaveBeenCalled();
  });
  it('blocks revoked sessions before actions, pings, and event delivery', async () => {
    const hub = fixture(), peer = hub.peer();
    let allowed = true;
    hub.connectClient(peer.socket, () => allowed);
    await hub.send(peer.socket, { type: 'thread.watch', threadId: 'main' });
    const before = peer.received.length;
    allowed = false;
    await hub.send(peer.socket, { type: 'rpc', id: 'blocked', method: 'turn/start', params: {} });
    await hub.send(peer.socket, { type: 'ping' });
    hub.broadcast({ type: 'event', method: 'turn/completed', params: { threadId: 'main' } });
    expect(hub.native).not.toHaveBeenCalled();
    expect(peer.received).toHaveLength(before);
    expect(peer.socket.close).toHaveBeenCalledWith(1008, 'Authentication expired');
    hub.disconnectClient(peer.socket);
    expect(hub.clients.size).toBe(0);
  });

  it('suppresses antigravity conversation and catalogue events for background clients while preserving operation/changed, Codex, and Claude events', async () => {
    const hub = fixture(), bg = hub.peer();
    hub.connectClient(bg.socket);
    expect(hub.hasForegroundClients()).toBe(true);

    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-1' } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/catalogue/changed', params: { indexing: false } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-replay', status: 'applied' } });
    hub.broadcast({ type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't1' } } });
    hub.broadcast({ type: 'server.request', requestId: 'req-1', method: 'item/commandExecution/requestApproval', params: { threadId: 'main' } });
    hub.broadcast({ type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-1' } });

    const beforeResume = bg.received.length;
    await hub.send(bg.socket, {
      type: 'sync.resume', epoch: hub.eventJournal.epoch, after: 0, threadId: 'main', background: true
    });
    expect(hub.hasForegroundClients()).toBe(false);

    const replayed = bg.received.slice(beforeResume);
    expect(replayed.some(message => message.type === 'event' &&
      (message.method === 'provider/antigravity/conversation/changed' || message.method === 'provider/antigravity/catalogue/changed'))).toBe(false);
    expect(replayed).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-replay', status: 'applied' } }),
      expect.objectContaining({ type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't1' } } }),
      expect.objectContaining({ type: 'server.request', requestId: 'req-1' }),
      expect.objectContaining({ type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-1' } }),
      expect.objectContaining({ type: 'sync.ready', resumed: true, sequence: 6 })
    ]));

    const beforeLive = bg.received.length;
    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-2' } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/catalogue/changed', params: { indexing: true } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-1', status: 'applied' } });
    hub.broadcast({ type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't2' } } });
    hub.broadcast({ type: 'server.request', requestId: 'req-2', method: 'item/commandExecution/requestApproval', params: { threadId: 'main' } });
    hub.broadcast({ type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-2' } });

    const live = bg.received.slice(beforeLive);
    expect(live).toMatchObject([
      { type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-1', status: 'applied' } },
      { type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't2' } } },
      { type: 'server.request', requestId: 'req-2' },
      { type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-2' } }
    ]);

    hub.disconnectClient(bg.socket);
    const watchBg = hub.peer();
    hub.connectClient(watchBg.socket);
    await hub.send(watchBg.socket, { type: 'thread.watch', threadId: 'main', background: true });
    expect(hub.hasForegroundClients()).toBe(false);
    const beforeWatchLive = watchBg.received.length;
    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-3' } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/catalogue/changed', params: { indexing: false } });
    hub.broadcast({ type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-2', status: 'applied' } });
    hub.broadcast({ type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't3' } } });
    hub.broadcast({ type: 'server.request', requestId: 'req-3', method: 'item/commandExecution/requestApproval', params: { threadId: 'main' } });
    hub.broadcast({ type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-3' } });
    expect(watchBg.received.slice(beforeWatchLive)).toMatchObject([
      { type: 'event', method: 'provider/antigravity/operation/changed', params: { opId: 'op-2', status: 'applied' } },
      { type: 'event', method: 'turn/completed', params: { threadId: 'main', turn: { id: 't3' } } },
      { type: 'server.request', requestId: 'req-3' },
      { type: 'event', method: 'provider/claude/conversation/changed', params: { conversationId: 'cl-3' } }
    ]);
  });

  it('flips hasForegroundClients back to true and restores antigravity delivery when returning to foreground', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    await hub.send(peer.socket, {
      type: 'sync.resume', epoch: hub.eventJournal.epoch, after: 0, threadId: 'main', background: true
    });
    expect(hub.hasForegroundClients()).toBe(false);

    const beforeSuppressed = peer.received.length;
    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-missed' } });
    expect(peer.received.slice(beforeSuppressed)).toHaveLength(0);

    const beforeForegroundResume = peer.received.length;
    await hub.send(peer.socket, {
      type: 'sync.resume', epoch: hub.eventJournal.epoch, after: 0, threadId: 'main'
    });
    expect(hub.hasForegroundClients()).toBe(true);
    expect(peer.received.slice(beforeForegroundResume)).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-missed' } })
    ]));

    const beforeLive = peer.received.length;
    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-live' } });
    expect(peer.received.slice(beforeLive)).toMatchObject([
      { type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-live' } }
    ]);

    await hub.send(peer.socket, { type: 'thread.watch', threadId: 'main', background: true });
    expect(hub.hasForegroundClients()).toBe(false);
    await hub.send(peer.socket, { type: 'thread.watch', threadId: 'main', background: false });
    expect(hub.hasForegroundClients()).toBe(true);
  });

  it('keeps legacy clients omitting background as foreground and ignores closed sockets', async () => {
    const hub = fixture(), legacy = hub.peer(), bg = hub.peer();
    expect(hub.hasForegroundClients()).toBe(false);

    hub.connectClient(legacy.socket);
    hub.connectClient(bg.socket);
    await hub.send(legacy.socket, { type: 'thread.watch', threadId: 'main' });
    await hub.send(bg.socket, { type: 'sync.resume', epoch: hub.eventJournal.epoch, after: 0, threadId: 'main', background: true });
    expect(hub.hasForegroundClients()).toBe(true);

    const legacyBefore = legacy.received.length;
    const bgBefore = bg.received.length;
    hub.broadcast({ type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-fg' } });
    expect(legacy.received.slice(legacyBefore)).toMatchObject([
      { type: 'event', method: 'provider/antigravity/conversation/changed', params: { conversationId: 'ag-fg' } }
    ]);
    expect(bg.received.slice(bgBefore)).toHaveLength(0);

    hub.disconnectClient(legacy.socket);
    expect(hub.hasForegroundClients()).toBe(false);

    const closing = hub.peer();
    hub.connectClient(closing.socket);
    expect(hub.hasForegroundClients()).toBe(true);
    Object.defineProperty(closing.socket, 'readyState', { value: 3 });
    expect(hub.hasForegroundClients()).toBe(false);
  });

  it('rejects non-boolean background values on thread.watch and sync.resume without breaking the peer', async () => {
    const hub = fixture(), peer = hub.peer();
    hub.connectClient(peer.socket);
    const invalid = [
      '{"type":"thread.watch","threadId":null,"background":"true"}',
      '{"type":"thread.watch","threadId":"main","background":1}',
      '{"type":"thread.watch","threadId":"main","background":null}',
      '{"type":"sync.resume","epoch":null,"after":0,"threadId":null,"background":"true"}',
      '{"type":"sync.resume","epoch":null,"after":0,"threadId":"main","background":0}',
      '{"type":"sync.resume","epoch":null,"after":0,"threadId":"main","background":{}}'
    ];
    for (const raw of invalid) {
      await expect(hub.handleClientMessage(peer.socket, raw)).resolves.toBeUndefined();
      expect(peer.received.at(-1)).toMatchObject({ type: 'error' });
    }
    expect(hub.hasForegroundClients()).toBe(true);
    await hub.send(peer.socket, { type: 'ping' });
    expect(peer.received.at(-1)).toMatchObject({ type: 'pong' });
  });

  it('classifies only non-operation provider/antigravity/* events as background-suppressed', () => {
    expect(isBackgroundSuppressed({ type: 'event', method: 'provider/antigravity/conversation/changed', params: {} })).toBe(true);
    expect(isBackgroundSuppressed({ type: 'event', method: 'provider/antigravity/catalogue/changed', params: {} })).toBe(true);
    expect(isBackgroundSuppressed({ type: 'event', method: 'provider/antigravity/operation/changed', params: {} })).toBe(false);
    expect(isBackgroundSuppressed({ type: 'event', method: 'provider/claude/conversation/changed', params: {} })).toBe(false);
    expect(isBackgroundSuppressed({ type: 'event', method: 'turn/completed', params: { threadId: 'main' } })).toBe(false);
    expect(isBackgroundSuppressed({ type: 'server.request', requestId: '1', method: 'provider/antigravity/fake', params: {} })).toBe(false);
    expect(isBackgroundSuppressed({ type: 'bridge.status', status: 'ready' })).toBe(false);
  });
});
