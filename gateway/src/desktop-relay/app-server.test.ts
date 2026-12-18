import { afterEach, describe, expect, it, vi } from 'vitest';

const rpc = vi.hoisted(() => vi.fn());
vi.mock('capnweb', () => ({ newMessagePortRpcSession: rpc }));

afterEach(() => {
  window.__agentRelayAppServer?.close();
  vi.unstubAllGlobals();
  vi.resetModules();
  rpc.mockReset();
});

const resource = () => ({ onRpcBroken: vi.fn(), [Symbol.dispose]: vi.fn() });
type Listener = (event: unknown) => void;
const approval = { id: 4, method: 'item/commandExecution/requestApproval',
  params: { threadId: 't', turnId: 'turn-1', itemId: 'i' } };

async function attach(withManager = true) {
  const events = new Map<string, Listener>();
  const manager = {
    ...resource(),
    subscribe({ event, listener }: { event?: string; listener: Listener }) {
      events.set(event ?? 'notification', listener);
      return resource();
    },
    getConversationHistoryMetadata: vi.fn().mockResolvedValue({ requests: [approval] }),
    replyWithCommandExecutionApprovalDecision: vi.fn()
  };
  const managers = { ...resource(),
    open: () => ({ manager, status: 'ready', directPortGeneration: 1 }),
    subscribe(_host: string, listener: Listener) { events.set('manager', listener); return resource(); }
  };
  const service = { ...resource(), request: vi.fn(), respond: vi.fn() };
  const host = { ...resource(), services: { appServer: service, appServerManagers: withManager ? managers : null } };
  rpc.mockReturnValue(host);
  const pending = new Map();
  vi.stubGlobal('window', { location: { origin: 'app://-' }, postMessage: vi.fn(), __codexRemotePendingRequests: pending });
  vi.stubGlobal('MessageChannel', class { port1 = { close: vi.fn() }; port2 = {}; });
  await import('./app-server');
  const forward = vi.fn(frame => {
    if (frame.type === 'mcp-request') pending.set(frame.request.id, frame.request);
    if (frame.method === 'serverRequest/resolved') pending.delete(frame.params.requestId);
  });
  expect(await window.__agentRelayConnect(forward)).toBe(true);
  return { relay: window.__agentRelayAppServer!, events, forward, service, manager, host };
}

describe('Desktop app host RPC', () => {
  it('delivers the full stream, suppresses redundant window events and releases a replaced manager', async () => {
    const { events, relay, forward, host } = await attach();
    const delta = { method: 'item/agentMessage/delta', params: { threadId: 't', delta: 'one' } };
    events.get('notification')!(delta);
    expect(forward).toHaveBeenCalledExactlyOnceWith({ type: 'mcp-notification', hostId: 'local', ...delta });
    expect(relay.manages(delta.method)).toBe(true);
    expect(relay.manages('account/updated')).toBe(false);
    events.get('manager')!({ status: 'ready', directPortGeneration: 2 });
    expect(forward).toHaveBeenLastCalledWith({ type: 'app-server-disconnected' });
    expect(host[Symbol.dispose]).toHaveBeenCalledOnce();
    expect(window.__agentRelayAppServer).toBeUndefined();
  });

  it('forwards inline errors and uses the ordinary response service without a manager', async () => {
    const { relay, forward, service } = await attach(false);
    const reply = { type: 'mcp-response', hostId: 'local', message: { id: 'x', error: { message: 'failed' } } };
    service.request.mockResolvedValue(reply);
    await relay.request({ request: { id: 'x' } });
    expect(forward).toHaveBeenCalledExactlyOnceWith(reply);
    await relay.respond({ threadId: 't', response: { id: 4, result: { decision: 'decline' } } });
    expect(service.respond).toHaveBeenCalledOnce();
    expect(relay.manages('item/agentMessage/delta')).toBe(false);
  });

  it('reads the current approval and replies only once through its owning manager', async () => {
    const { events, relay, manager, service, forward } = await attach();
    events.get('approval-request')!({ conversationId: 't', requestId: 4 });
    await vi.waitFor(() => expect(forward).toHaveBeenCalledWith({ type: 'mcp-request', hostId: 'local', request: approval }));
    const response = { threadId: 't', response: { id: 4, result: { decision: 'decline' } } };
    await relay.respond(response);
    await expect(relay.respond(response)).rejects.toThrow();
    expect(manager.replyWithCommandExecutionApprovalDecision).toHaveBeenCalledExactlyOnceWith('t', 4, 'decline');
    expect(service.respond).not.toHaveBeenCalled();
  });

  it('does not restore a request resolved while its metadata was being fetched', async () => {
    const { events, forward } = await attach();
    events.get('approval-request')!({ conversationId: 't', requestId: 4 });
    events.get('approval-resolved')!({ conversationId: 't', requestId: 4 });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(forward).not.toHaveBeenCalled();
  });
});
