import { isSafeExternalUrl, normalizeAppsDiscovery } from './state';
import type {
  AppActionResponse,
  AppBindingKey,
  AppBrowseResponse,
  AppSaveBindingRequest,
  AppSaveBindingResponse,
  AppsDiscoveryPayload,
  AppVerifyRequest,
  AppVerifyResponse,
  HostBridgeAction,
  HostInfoPayload,
  HostPushEvent,
  WorkbenchAgent,
  WorkbenchLogsResponse,
  WorkbenchSnapshotResponse,
  WorkbenchTaskDetailResponse
} from './types';

export interface WorkbenchTransport {
  readonly mode: 'webview2' | 'http';
  getHostInfo(): Promise<HostInfoPayload>;
  getSnapshot(opts?: { fresh?: boolean }): Promise<WorkbenchSnapshotResponse>;
  getTaskDetail(
    params: { agent: WorkbenchAgent; id: string; scope?: string | null },
    signal?: AbortSignal
  ): Promise<WorkbenchTaskDetailResponse>;
  getLogs(limit?: number): Promise<WorkbenchLogsResponse>;
  scanApps(opts?: { force?: boolean }): Promise<AppsDiscoveryPayload>;
  verifyAppPath(req: AppVerifyRequest): Promise<AppVerifyResponse>;
  browseAppPath(req: { app: AppBindingKey; currentPath?: string }): Promise<AppBrowseResponse>;
  saveAppBinding(req: AppSaveBindingRequest): Promise<AppSaveBindingResponse>;
  resetAppAuto(req: { app: AppBindingKey }): Promise<AppActionResponse>;
  launchApp(req: {
    app: AppBindingKey | WorkbenchAgent | string;
    taskId?: string;
    workspace?: string | null;
    scope?: string | null;
  }): Promise<AppActionResponse>;
  openClaudeDialog(): Promise<AppActionResponse>;
  startGateway(): Promise<AppActionResponse>;
  stopGateway(): Promise<AppActionResponse>;
  openManager(): Promise<AppActionResponse>;
  openLogsFolder(): Promise<AppActionResponse>;
  openPhonePreview(): Promise<AppActionResponse>;
  copyText(text: string): Promise<AppActionResponse>;
  openExternal(url: string): Promise<AppActionResponse>;
  subscribe(listener: (event: HostPushEvent) => void): () => void;
  setStreamActive(active: boolean): void;
  dispose(): void;
}

interface BridgeResponseEnvelope {
  id?: string;
  ok?: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function createAbortError(): Error {
  const err = new Error('The operation was aborted.');
  err.name = 'AbortError';
  return err;
}

function extractTokenFromHashAndScrub(): string | undefined {
  if (typeof window === 'undefined') return undefined;
  const hash = window.location.hash || '';
  if (!hash || hash.length < 2) return undefined;
  const raw = hash.slice(1);
  const params = new URLSearchParams(raw);
  const token = params.get('token')?.trim();
  if (!token) return undefined;
  params.delete('token');
  const nextHash = params.toString();
  const cleanUrl = `${window.location.pathname}${window.location.search}${nextHash ? `#${nextHash}` : ''}`;
  try {
    window.history.replaceState(null, '', cleanUrl);
  } catch {
    // Ignore history restrictions in sandboxed environments
  }
  return token;
}

class WebView2Transport implements WorkbenchTransport {
  readonly mode = 'webview2' as const;
  private readonly webview: NonNullable<NonNullable<Window['chrome']>['webview']>;
  private readonly pending = new Map<string, PendingRpc>();
  private readonly listeners = new Set<(event: HostPushEvent) => void>();
  private nextId = 1;
  private disposed = false;

  constructor(webview: NonNullable<NonNullable<Window['chrome']>['webview']>) {
    this.webview = webview;
    this.webview.addEventListener('message', this.handleMessage);
  }

  private readonly handleMessage = (event: MessageEvent): void => {
    let payload: unknown = event.data;
    if (typeof payload === 'string') {
      try {
        payload = JSON.parse(payload);
      } catch {
        return;
      }
    }
    if (!payload || typeof payload !== 'object') return;
    const obj = payload as Record<string, unknown>;

    if (typeof obj.event === 'string') {
      const pushEvent = obj as unknown as HostPushEvent;
      for (const listener of this.listeners) {
        listener(pushEvent);
      }
      return;
    }

    if (typeof obj.id === 'string') {
      const entry = this.pending.get(obj.id);
      if (!entry) return;
      this.pending.delete(obj.id);
      if (entry.timer !== null) clearTimeout(entry.timer);
      const env = obj as BridgeResponseEnvelope;
      if (env.ok === false) {
        const err = new Error(env.error || '宿主操作失败') as Error & { code?: string | undefined; data?: unknown };
        if (env.code !== undefined) err.code = env.code;
        if (env.data !== undefined) err.data = env.data;
        entry.reject(err);
      } else {
        entry.resolve(env.data !== undefined ? env.data : obj);
      }
    }
  };

  private call<T>(
    action: HostBridgeAction,
    payload: Record<string, unknown> = {},
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (this.disposed) {
      return Promise.reject(new Error('工作台桥接已关闭'));
    }
    if (options?.signal?.aborted) {
      return Promise.reject(createAbortError());
    }

    const id = `wb_${Date.now()}_${this.nextId++}`;
    const timeoutMs = options?.timeoutMs ?? 20_000;

    return new Promise<T>((resolve, reject) => {
      const onAbort = (): void => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        if (entry.timer !== null) clearTimeout(entry.timer);
        reject(createAbortError());
      };

      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              options?.signal?.removeEventListener('abort', onAbort);
              reject(new Error(`宿主请求超时 (${action})`));
            }, timeoutMs)
          : null;

      if (options?.signal) {
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, {
        resolve: value => {
          options?.signal?.removeEventListener('abort', onAbort);
          resolve(value as T);
        },
        reject: err => {
          options?.signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer
      });

      try {
        this.webview.postMessage({ id, action, payload });
      } catch (err) {
        this.pending.delete(id);
        if (timer !== null) clearTimeout(timer);
        options?.signal?.removeEventListener('abort', onAbort);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async getHostInfo(): Promise<HostInfoPayload> {
    const info = await this.call<Partial<HostInfoPayload>>('host.info');
    return {
      mode: 'webview2',
      supportsNativeDialogs: true,
      supportsAppLaunch: true,
      ...info
    };
  }

  getSnapshot(opts?: { fresh?: boolean }): Promise<WorkbenchSnapshotResponse> {
    return this.call<WorkbenchSnapshotResponse>('workbench.snapshot', { fresh: Boolean(opts?.fresh) });
  }

  getTaskDetail(
    params: { agent: WorkbenchAgent; id: string; scope?: string | null },
    signal?: AbortSignal
  ): Promise<WorkbenchTaskDetailResponse> {
    return this.call<WorkbenchTaskDetailResponse>(
      'workbench.taskDetail',
      {
        agent: params.agent,
        id: params.id,
        ...(params.scope ? { scope: params.scope } : {})
      },
      signal ? { signal } : undefined
    );
  }

  getLogs(limit = 200): Promise<WorkbenchLogsResponse> {
    return this.call<WorkbenchLogsResponse>('workbench.logs', { limit });
  }

  async scanApps(opts?: { force?: boolean }): Promise<AppsDiscoveryPayload> {
    const raw = await this.call<unknown>('apps.scan', { force: Boolean(opts?.force) }, { timeoutMs: 45_000 });
    return normalizeAppsDiscovery(raw);
  }

  async verifyAppPath(req: AppVerifyRequest): Promise<AppVerifyResponse> {
    try {
      return await this.call<AppVerifyResponse>('apps.verify', { ...req });
    } catch (err) {
      return { ok: false, verified: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async browseAppPath(req: { app: AppBindingKey; currentPath?: string }): Promise<AppBrowseResponse> {
    try {
      return await this.call<AppBrowseResponse>('apps.browse', { ...req }, { timeoutMs: 0 });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async saveAppBinding(req: AppSaveBindingRequest): Promise<AppSaveBindingResponse> {
    try {
      const res = await this.call<AppSaveBindingResponse>('apps.saveBinding', { ...req });
      if (res.discovery) {
        return { ...res, discovery: normalizeAppsDiscovery(res.discovery) };
      }
      return res;
    } catch (err) {
      const extra = (err as Error & { data?: Partial<AppSaveBindingResponse>; code?: string }).data;
      if (extra?.needsConfirmation) {
        return {
          ok: false,
          needsConfirmation: true,
          warning: extra.warning ?? (err instanceof Error ? err.message : '切换运行环境前请确认。')
        };
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        code: (err as Error & { code?: string }).code ?? null
      };
    }
  }

  async resetAppAuto(req: { app: AppBindingKey }): Promise<AppActionResponse> {
    try {
      const res = await this.call<AppActionResponse>('apps.resetAuto', { ...req });
      if (res.discovery) {
        return { ...res, discovery: normalizeAppsDiscovery(res.discovery) };
      }
      return res;
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async launchApp(req: {
    app: AppBindingKey | WorkbenchAgent | string;
    taskId?: string;
    workspace?: string | null;
    scope?: string | null;
  }): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('apps.launch', { ...req });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async openClaudeDialog(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('apps.openClaudeDialog', {}, { timeoutMs: 0 });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async startGateway(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('gateway.start', {}, { timeoutMs: 30_000 });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async stopGateway(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('gateway.stop', {}, { timeoutMs: 25_000 });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async openManager(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('gateway.openManager');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async openLogsFolder(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('gateway.openLogsFolder');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async openPhonePreview(): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('gateway.openPhonePreview');
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async copyText(text: string): Promise<AppActionResponse> {
    try {
      return await this.call<AppActionResponse>('host.copyText', { text });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async openExternal(url: string): Promise<AppActionResponse> {
    if (!isSafeExternalUrl(url)) {
      return { ok: false, error: '已拦截不安全的外部链接地址。', code: 'UNSAFE_URL' };
    }
    try {
      return await this.call<AppActionResponse>('host.openExternal', { url });
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  subscribe(listener: (event: HostPushEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  setStreamActive(_active: boolean): void {
    // WebView2 receives push notifications directly from native host
  }

  dispose(): void {
    this.disposed = true;
    this.webview.removeEventListener('message', this.handleMessage);
    for (const entry of this.pending.values()) {
      if (entry.timer !== null) clearTimeout(entry.timer);
      entry.reject(createAbortError());
    }
    this.pending.clear();
    this.listeners.clear();
  }
}

class HttpStandaloneTransport implements WorkbenchTransport {
  readonly mode = 'http' as const;
  private readonly apiBase: string;
  private readonly mockApiBase: string;
  private readonly token: string | undefined;
  private readonly listeners = new Set<(event: HostPushEvent) => void>();
  private streamActive = true;
  private sseAbort: AbortController | null = null;
  private sseReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor() {
    const cfg = typeof window !== 'undefined' ? window.__AGENTRELAY_WORKBENCH_CONFIG__ : undefined;
    this.apiBase = (cfg?.apiBase ?? '/api/desktop-workbench').replace(/\/$/, '');
    this.mockApiBase = (cfg?.mockApiBase ?? '/api/desktop-workbench-mock').replace(/\/$/, '');
    this.token = cfg?.token?.trim() || extractTokenFromHashAndScrub();
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const base: Record<string, string> = {
      Accept: 'application/json',
      ...(extra || {})
    };
    if (this.token) {
      base['X-AgentRelay-Desktop-Token'] = this.token;
    }
    return base;
  }

  private async requestJson<T>(url: string, init?: RequestInit): Promise<T> {
    const resp = await fetch(url, {
      credentials: 'same-origin',
      ...init,
      headers: this.headers(init?.headers as Record<string, string> | undefined)
    });
    const text = await resp.text();
    let parsed: unknown = null;
    if (text) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = null;
      }
    }
    if (!resp.ok) {
      const msg =
        parsed && typeof parsed === 'object' && typeof (parsed as Record<string, unknown>).error === 'string'
          ? String((parsed as Record<string, unknown>).error)
          : `HTTP ${resp.status}`;
      const err = new Error(msg) as Error & { status?: number; payload?: unknown };
      err.status = resp.status;
      err.payload = parsed;
      throw err;
    }
    return parsed as T;
  }

  private async postMock<T>(path: string, body: Record<string, unknown>, fallback: T): Promise<T> {
    try {
      return await this.requestJson<T>(`${this.mockApiBase}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } catch (err) {
      const typed = err as Error & { status?: number; payload?: unknown };
      if (typed.payload && typeof typed.payload === 'object') {
        return typed.payload as T;
      }
      if (typed.status === 404 || typed.status === 405) {
        return fallback;
      }
      return {
        ...fallback,
        error: typed.message || '请求失败'
      };
    }
  }

  async getHostInfo(): Promise<HostInfoPayload> {
    try {
      const info = await this.requestJson<Partial<HostInfoPayload>>(`${this.mockApiBase}/host-info`);
      return {
        mode: 'http',
        supportsNativeDialogs: Boolean(info.supportsNativeDialogs),
        supportsAppLaunch: Boolean(info.supportsAppLaunch),
        ...info
      };
    } catch {
      return {
        mode: 'http',
        gatewayOnline: true,
        managerUrl: '/deskduo',
        phonePreviewUrl: '/',
        supportsNativeDialogs: false,
        supportsAppLaunch: false
      };
    }
  }

  getSnapshot(opts?: { fresh?: boolean }): Promise<WorkbenchSnapshotResponse> {
    const qs = opts?.fresh ? '?fresh=1' : '';
    return this.requestJson<WorkbenchSnapshotResponse>(`${this.apiBase}/snapshot${qs}`);
  }

  getTaskDetail(
    params: { agent: WorkbenchAgent; id: string; scope?: string | null },
    signal?: AbortSignal
  ): Promise<WorkbenchTaskDetailResponse> {
    const search = new URLSearchParams({ agent: params.agent, id: params.id });
    if (params.scope) search.set('scope', params.scope);
    return this.requestJson<WorkbenchTaskDetailResponse>(
      `${this.apiBase}/task?${search.toString()}`,
      signal ? { signal } : undefined
    );
  }

  getLogs(limit = 200): Promise<WorkbenchLogsResponse> {
    return this.requestJson<WorkbenchLogsResponse>(`${this.apiBase}/logs?limit=${encodeURIComponent(String(limit))}`);
  }

  async scanApps(opts?: { force?: boolean }): Promise<AppsDiscoveryPayload> {
    const res = await this.postMock<unknown>(
      '/apps/scan',
      { force: Boolean(opts?.force) },
      {
        ok: false,
        scannedAt: null,
        error: '当前为浏览器预览模式，本机应用自动发现与路径绑定请在 AgentRelay 桌面窗口中使用。'
      }
    );
    return normalizeAppsDiscovery(res);
  }

  verifyAppPath(req: AppVerifyRequest): Promise<AppVerifyResponse> {
    return this.postMock<AppVerifyResponse>(
      '/apps/verify',
      { ...req },
      { ok: false, verified: false, error: '浏览器预览模式不支持本机文件签名校验。', code: 'NATIVE_HOST_REQUIRED' }
    );
  }

  browseAppPath(req: { app: AppBindingKey; currentPath?: string }): Promise<AppBrowseResponse> {
    return this.postMock<AppBrowseResponse>(
      '/apps/browse',
      { ...req },
      { ok: false, error: '浏览器预览模式不支持系统文件选择器，请在桌面窗口中使用。' }
    );
  }

  async saveAppBinding(req: AppSaveBindingRequest): Promise<AppSaveBindingResponse> {
    const res = await this.postMock<AppSaveBindingResponse>(
      '/apps/save-binding',
      { ...req },
      { ok: false, error: '浏览器预览模式不支持写入本机绑定配置。', code: 'NATIVE_HOST_REQUIRED' }
    );
    if (res.discovery) {
      return { ...res, discovery: normalizeAppsDiscovery(res.discovery) };
    }
    return res;
  }

  async resetAppAuto(req: { app: AppBindingKey }): Promise<AppActionResponse> {
    const res = await this.postMock<AppActionResponse>(
      '/apps/reset-auto',
      { ...req },
      { ok: false, error: '浏览器预览模式不支持重置本机绑定配置。', code: 'NATIVE_HOST_REQUIRED' }
    );
    if (res.discovery) {
      return { ...res, discovery: normalizeAppsDiscovery(res.discovery) };
    }
    return res;
  }

  launchApp(req: {
    app: AppBindingKey | WorkbenchAgent | string;
    taskId?: string;
    workspace?: string | null;
    scope?: string | null;
  }): Promise<AppActionResponse> {
    return this.postMock<AppActionResponse>(
      '/apps/launch',
      { ...req },
      { ok: false, error: '当前处于浏览器预览模式，请手动切换回对应的桌面软件处理。', code: 'NATIVE_HOST_REQUIRED' }
    );
  }

  openClaudeDialog(): Promise<AppActionResponse> {
    return this.postMock<AppActionResponse>(
      '/apps/open-claude-dialog',
      {},
      { ok: false, error: '请在 AgentRelay Windows 托盘或桌面窗口中打开 Claude 环境设置。' }
    );
  }

  startGateway(): Promise<AppActionResponse> {
    return this.postMock<AppActionResponse>(
      '/gateway/start',
      {},
      { ok: false, error: '请通过 Windows 托盘菜单启动网关。' }
    );
  }

  stopGateway(): Promise<AppActionResponse> {
    return this.postMock<AppActionResponse>(
      '/gateway/stop',
      {},
      { ok: false, error: '请通过 Windows 托盘菜单停止网关。' }
    );
  }

  async openManager(): Promise<AppActionResponse> {
    const mock = await this.postMock<AppActionResponse>('/gateway/open-manager', {}, { ok: false, code: 'FALLBACK' });
    if (mock.ok) return mock;
    if (typeof window !== 'undefined') {
      window.open('/deskduo', '_blank', 'noopener,noreferrer');
      return { ok: true, message: '已在新窗口打开原总控台。' };
    }
    return { ok: false, error: '无法打开原总控台。' };
  }

  openLogsFolder(): Promise<AppActionResponse> {
    return this.postMock<AppActionResponse>(
      '/gateway/open-logs-folder',
      {},
      { ok: false, error: '浏览器预览模式无法打开本地资源管理器目录。' }
    );
  }

  async openPhonePreview(): Promise<AppActionResponse> {
    const mock = await this.postMock<AppActionResponse>(
      '/gateway/open-phone-preview',
      {},
      { ok: false, code: 'FALLBACK' }
    );
    if (mock.ok) return mock;
    if (typeof window !== 'undefined') {
      window.open('/', '_blank', 'noopener,noreferrer');
      return { ok: true, message: '已在新窗口打开手机网页预览。' };
    }
    return { ok: false, error: '无法打开手机网页预览。' };
  }

  async copyText(text: string): Promise<AppActionResponse> {
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return { ok: true, message: '已复制到剪贴板' };
      }
    } catch {
      // Fallback below
    }
    return this.postMock<AppActionResponse>(
      '/host/copy-text',
      { text },
      { ok: true, message: '已准备复制路径' }
    );
  }

  async openExternal(url: string): Promise<AppActionResponse> {
    if (!isSafeExternalUrl(url)) {
      return { ok: false, error: '已拦截不安全的外部链接地址。', code: 'UNSAFE_URL' };
    }
    const mock = await this.postMock<AppActionResponse>(
      '/host/open-external',
      { url },
      { ok: false, code: 'FALLBACK' }
    );
    if (mock.ok) return mock;
    if (typeof window !== 'undefined') {
      window.open(url, '_blank', 'noopener,noreferrer');
      return { ok: true };
    }
    return { ok: false, error: '无法打开外部链接。' };
  }

  subscribe(listener: (event: HostPushEvent) => void): () => void {
    this.listeners.add(listener);
    if (this.listeners.size === 1 && this.streamActive) {
      this.startSse();
    }
    return () => {
      this.listeners.delete(listener);
      if (this.listeners.size === 0) {
        this.stopSse();
      }
    };
  }

  setStreamActive(active: boolean): void {
    this.streamActive = active;
    if (!active) {
      this.stopSse();
    } else if (this.listeners.size > 0 && !this.sseAbort && !this.disposed) {
      this.startSse();
    }
  }

  dispose(): void {
    this.disposed = true;
    this.stopSse();
    this.listeners.clear();
  }

  private emit(event: HostPushEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private stopSse(): void {
    if (this.sseReconnectTimer !== null) {
      clearTimeout(this.sseReconnectTimer);
      this.sseReconnectTimer = null;
    }
    if (this.sseAbort) {
      this.sseAbort.abort();
      this.sseAbort = null;
    }
  }

  private startSse(): void {
    if (this.disposed || !this.streamActive || this.sseAbort) return;
    const controller = new AbortController();
    this.sseAbort = controller;

    void (async () => {
      try {
        const resp = await fetch(`${this.apiBase}/events`, {
          method: 'GET',
          credentials: 'same-origin',
          headers: this.headers({ Accept: 'text/event-stream' }),
          signal: controller.signal
        });
        if (!resp.ok || !resp.body) {
          throw new Error(`SSE status ${resp.status}`);
        }
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let currentEvent = 'message';
        let dataLines: string[] = [];

        const flushFrame = (): void => {
          if (dataLines.length === 0) {
            currentEvent = 'message';
            return;
          }
          const rawData = dataLines.join('\n').trim();
          const eventName = currentEvent;
          currentEvent = 'message';
          dataLines = [];
          if (eventName === 'changed' || eventName === 'gateway_changed') {
            let parsed: Record<string, unknown> = {};
            if (rawData) {
              try {
                parsed = JSON.parse(rawData) as Record<string, unknown>;
              } catch {
                parsed = {};
              }
            }
            this.emit({
              event: 'gateway_changed',
              data: parsed as { reason?: string; agent?: string; threadId?: string; at?: string }
            });
          }
        };

        while (!this.disposed && this.streamActive) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            if (line === '') {
              flushFrame();
            } else if (line.startsWith(':')) {
              continue;
            } else if (line.startsWith('event:')) {
              currentEvent = line.slice(6).trim();
            } else if (line.startsWith('data:')) {
              dataLines.push(line.slice(5).trimStart());
            }
          }
        }
      } catch {
        // Reconnect below if still active
      } finally {
        if (this.sseAbort === controller) {
          this.sseAbort = null;
        }
        if (!this.disposed && this.streamActive && this.listeners.size > 0) {
          this.sseReconnectTimer = setTimeout(() => {
            this.sseReconnectTimer = null;
            this.startSse();
          }, 3000);
        }
      }
    })();
  }
}

export function createWorkbenchTransport(): WorkbenchTransport {
  if (typeof window !== 'undefined' && window.chrome?.webview?.postMessage) {
    return new WebView2Transport(window.chrome.webview);
  }
  return new HttpStandaloneTransport();
}
