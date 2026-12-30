import type {
  AppBindingRecord,
  AppsDiscoveryPayload,
  WorkbenchAgent,
  WorkbenchNavSection,
  WorkbenchProviderSummary,
  WorkbenchSnapshotResponse,
  WorkbenchTaskGroup,
  WorkbenchTaskItem,
  WorkbenchTaskState
} from './types';

export interface TaskFilterState {
  nav: WorkbenchNavSection;
  agent: WorkbenchAgent | 'all';
  query: string;
}

export interface StateDisplayMeta {
  label: string;
  tone: 'danger' | 'warning' | 'active' | 'violet' | 'info' | 'success' | 'neutral' | 'muted';
  glyph: string;
  iconName:
    | 'approval'
    | 'question'
    | 'running'
    | 'background'
    | 'queued'
    | 'accepted'
    | 'completed'
    | 'failed'
    | 'interrupted'
    | 'stale'
    | 'idle'
    | 'offline';
}

export interface GroupedTaskSections {
  needsMe: WorkbenchTaskItem[];
  running: WorkbenchTaskItem[];
  endedErrors: WorkbenchTaskItem[];
  completed: WorkbenchTaskItem[];
  other: WorkbenchTaskItem[];
}

export interface DerivedTaskCounts {
  needsMe: number;
  running: number;
  completed: number;
  endedErrors: number;
  other: number;
  total: number;
}

export interface PartialAlertSummary {
  hasIssues: boolean;
  gatewayOffline: boolean;
  messages: string[];
  degradedProviders: WorkbenchProviderSummary[];
}

export interface ProviderCardMetricsDisplay {
  totalActive: number;
  needsMeText: string;
  runningText: string;
  runningSubText: string | null;
  loadedText: string;
  isUnverified: boolean;
}

export const AGENT_LABELS: Record<WorkbenchAgent, string> = {
  codex: 'Codex',
  antigravity: 'Antigravity',
  claude: 'Claude'
};

export const STATE_DISPLAY_MAP: Record<WorkbenchTaskState, StateDisplayMeta> = {
  waiting_approval: { label: '待审批', tone: 'danger', glyph: '!', iconName: 'approval' },
  waiting_question: { label: '待回答', tone: 'warning', glyph: '?', iconName: 'question' },
  running: { label: '运行中', tone: 'active', glyph: '●', iconName: 'running' },
  background_running: { label: '后台运行', tone: 'violet', glyph: '◎', iconName: 'background' },
  queued: { label: '排队中', tone: 'info', glyph: '◷', iconName: 'queued' },
  accepted: { label: '已接收', tone: 'info', glyph: '▸', iconName: 'accepted' },
  completed: { label: '已完成', tone: 'success', glyph: '✓', iconName: 'completed' },
  failed: { label: '失败', tone: 'danger', glyph: '✕', iconName: 'failed' },
  interrupted: { label: '已中断', tone: 'warning', glyph: '■', iconName: 'interrupted' },
  stale_unverified: { label: '待核实', tone: 'warning', glyph: '▲', iconName: 'stale' },
  unknown: { label: '未知', tone: 'neutral', glyph: '?', iconName: 'question' },
  offline: { label: '离线', tone: 'muted', glyph: '◌', iconName: 'offline' }
};

export function formatProviderCardMetrics(
  provider: WorkbenchProviderSummary,
  gatewayOnline: boolean
): ProviderCardMetricsDisplay {
  const totalActive = provider.runningCount + provider.backgroundCount;
  const isOfflineOrError = !gatewayOnline || provider.status === 'offline' || provider.status === 'error';
  const isPartial = Boolean(provider.partial || provider.error || isOfflineOrError);

  const needsMeText =
    provider.needsMeCount > 0
      ? isPartial
        ? `${provider.needsMeCount}+`
        : String(provider.needsMeCount)
      : isPartial
        ? '待核实'
        : '0';

  const runningText =
    totalActive > 0
      ? isPartial
        ? `${totalActive}+`
        : String(totalActive)
      : isPartial
        ? '待核实'
        : '0';

  const runningSubText =
    provider.backgroundCount > 0 ? `（后台 ${provider.backgroundCount}）` : null;

  const loadedText =
    provider.totalLoaded > 0
      ? isPartial
        ? `${provider.totalLoaded}+`
        : String(provider.totalLoaded)
      : isPartial
        ? '部分同步'
        : '0';

  return {
    totalActive,
    needsMeText,
    runningText,
    runningSubText,
    loadedText,
    isUnverified: isPartial
  };
}

export function makeIdentityKey(agent: WorkbenchAgent, id: string, scope?: string | null): string {
  return `${agent}|${scope || ''}|${id}`;
}

export function getStateDisplayMeta(state: WorkbenchTaskState | string, fallbackLabel?: string): StateDisplayMeta {
  const trimmedFallback = fallbackLabel?.trim() || '';
  if (state === 'idle') {
    return { label: trimmedFallback || '空闲', tone: 'neutral', glyph: '○', iconName: 'idle' };
  }
  if (state === 'unknown') {
    if (trimmedFallback === '空闲') {
      return { label: '空闲', tone: 'neutral', glyph: '○', iconName: 'idle' };
    }
    return {
      label: trimmedFallback || '未知',
      tone: 'neutral',
      glyph: '?',
      iconName: 'question'
    };
  }
  if (state in STATE_DISPLAY_MAP) {
    return STATE_DISPLAY_MAP[state as WorkbenchTaskState];
  }
  return {
    label: trimmedFallback || '未知',
    tone: 'neutral',
    glyph: '?',
    iconName: 'question'
  };
}

/**
 * Guarantees semantic integrity:
 * - waiting_approval / waiting_question ALWAYS go to needs_me.
 * - running / background_running / queued / accepted ALWAYS go to running.
 * - completed ONLY counts as completed when hasExplicitCompletion === true (idle != completed).
 * - unknown / offline / stale_unverified NEVER masquerade as completed.
 * - failed / interrupted NEVER masquerade as completed.
 */
export function resolveEffectiveTaskGroup(task: WorkbenchTaskItem): WorkbenchTaskGroup {
  if (task.state === 'waiting_approval' || task.state === 'waiting_question') {
    return 'needs_me';
  }
  if (
    task.state === 'running' ||
    task.state === 'background_running' ||
    task.state === 'queued' ||
    task.state === 'accepted'
  ) {
    return 'running';
  }
  if (task.state === 'completed') {
    return task.hasExplicitCompletion ? 'completed' : 'idle';
  }
  if (task.state === 'failed' || task.state === 'interrupted') {
    return task.group === 'needs_me' ? 'needs_me' : 'idle';
  }
  return 'idle';
}

export function isExplicitlyCompleted(task: WorkbenchTaskItem): boolean {
  return task.state === 'completed' && task.hasExplicitCompletion === true;
}

export function isEndedErrorTask(task: WorkbenchTaskItem): boolean {
  return task.state === 'failed' || task.state === 'interrupted';
}

const STATE_PRIORITY: Record<WorkbenchTaskState, number> = {
  waiting_approval: 1,
  waiting_question: 2,
  running: 3,
  background_running: 4,
  accepted: 5,
  queued: 6,
  failed: 7,
  interrupted: 8,
  completed: 9,
  stale_unverified: 10,
  unknown: 11,
  offline: 12
};

function parseTimeMs(value: string | null | undefined): number {
  if (!value) return 0;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

export function sortTasksForDisplay(tasks: readonly WorkbenchTaskItem[]): WorkbenchTaskItem[] {
  return [...tasks].sort((a, b) => {
    const pDiff = (STATE_PRIORITY[a.state] ?? 99) - (STATE_PRIORITY[b.state] ?? 99);
    if (pDiff !== 0) return pDiff;
    const tDiff = parseTimeMs(b.updatedAt || b.lastActivityAt) - parseTimeMs(a.updatedAt || a.lastActivityAt);
    if (tDiff !== 0) return tDiff;
    return a.identityKey.localeCompare(b.identityKey);
  });
}

export function matchesTaskQuery(task: WorkbenchTaskItem, rawQuery: string): boolean {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    task.title,
    task.project,
    task.summary,
    task.latestStep ?? '',
    task.waitReason ?? '',
    task.runtimeLabel ?? '',
    task.scope ?? '',
    AGENT_LABELS[task.agent] ?? task.agent
  ]
    .join('\n')
    .toLowerCase();
  return haystack.includes(q);
}

export function filterTasks(
  tasks: readonly WorkbenchTaskItem[],
  filter: TaskFilterState
): WorkbenchTaskItem[] {
  const filtered = tasks.filter(task => {
    if (filter.agent !== 'all' && task.agent !== filter.agent) {
      return false;
    }
    if (!matchesTaskQuery(task, filter.query)) {
      return false;
    }
    const effectiveGroup = resolveEffectiveTaskGroup(task);
    if (filter.nav === 'needs_me') {
      return effectiveGroup === 'needs_me';
    }
    if (filter.nav === 'running') {
      return effectiveGroup === 'running';
    }
    if (filter.nav === 'completed') {
      return isExplicitlyCompleted(task);
    }
    return true;
  });
  return sortTasksForDisplay(filtered);
}

export function groupTasksForSections(tasks: readonly WorkbenchTaskItem[]): GroupedTaskSections {
  const sections: GroupedTaskSections = {
    needsMe: [],
    running: [],
    endedErrors: [],
    completed: [],
    other: []
  };

  for (const task of sortTasksForDisplay(tasks)) {
    const group = resolveEffectiveTaskGroup(task);
    if (group === 'needs_me') {
      sections.needsMe.push(task);
    } else if (group === 'running') {
      sections.running.push(task);
    } else if (isExplicitlyCompleted(task)) {
      sections.completed.push(task);
    } else if (isEndedErrorTask(task)) {
      sections.endedErrors.push(task);
    } else {
      sections.other.push(task);
    }
  }
  return sections;
}

export function deriveTaskCounts(tasks: readonly WorkbenchTaskItem[]): DerivedTaskCounts {
  const sections = groupTasksForSections(tasks);
  return {
    needsMe: sections.needsMe.length,
    running: sections.running.length,
    completed: sections.completed.length,
    endedErrors: sections.endedErrors.length,
    other: sections.other.length,
    total: tasks.length
  };
}

export function buildPartialAlertSummary(
  snapshot: WorkbenchSnapshotResponse | null,
  gatewayOnline: boolean,
  gatewayError?: string | null
): PartialAlertSummary {
  const messages: string[] = [];
  const degradedProviders: WorkbenchProviderSummary[] = [];

  if (!gatewayOnline) {
    messages.push(
      gatewayError && gatewayError.trim()
        ? `本机网关离线：${gatewayError.trim()}`
        : '本机网关当前离线，无法刷新实时任务；仍可在“应用与路径”中检查与绑定软件，或直接启动网关。'
    );
  }

  if (snapshot) {
    for (const provider of snapshot.providers) {
      const isDegraded =
        provider.partial ||
        Boolean(provider.error) ||
        provider.status === 'offline' ||
        provider.status === 'error' ||
        provider.status === 'degraded';
      if (isDegraded) {
        degradedProviders.push(provider);
        const detail = provider.error || provider.partialReason || provider.statusLabel || '部分数据待核实';
        const lastOk = provider.lastSuccessAt ? `（上次成功 ${formatClockTime(provider.lastSuccessAt)}）` : '';
        messages.push(`${provider.label}：${detail}${lastOk}`);
      }
    }
    for (const warning of snapshot.warnings || []) {
      const trimmed = warning.trim();
      if (trimmed && !messages.includes(trimmed)) {
        messages.push(trimmed);
      }
    }
  }

  return {
    hasIssues: !gatewayOnline || Boolean(snapshot?.partial) || degradedProviders.length > 0 || messages.length > 0,
    gatewayOffline: !gatewayOnline,
    messages,
    degradedProviders
  };
}

/**
 * Monotonic request tracker + AbortController for race-free task detail fetching (D03).
 * Switching Task A -> Task B immediately aborts A and invalidates A's sequence number so a
 * delayed response or error from A can NEVER overwrite or flash on Task B.
 */
export class DetailRequestTracker {
  private seq = 0;
  private activeKey: string | null = null;
  private controller: AbortController | null = null;

  begin(identityKey: string): { seq: number; signal: AbortSignal } {
    this.abortCurrent();
    this.seq += 1;
    this.activeKey = identityKey;
    this.controller = new AbortController();
    return { seq: this.seq, signal: this.controller.signal };
  }

  isCurrent(seq: number, identityKey: string): boolean {
    return this.seq === seq && this.activeKey === identityKey;
  }

  clear(): void {
    this.abortCurrent();
    this.seq += 1;
    this.activeKey = null;
  }

  getActiveKey(): string | null {
    return this.activeKey;
  }

  private abortCurrent(): void {
    if (this.controller) {
      this.controller.abort();
      this.controller = null;
    }
  }
}

/**
 * Visibility-aware, non-overlapping refresh controller (D01, D03).
 * - Coalesces overlapping refreshes (never runs two snapshot fetches at once).
 * - Pauses periodic polling immediately when document/host hides.
 * - Immediately refreshes when returning to visible state.
 * - Disposes all timers cleanly.
 */
export interface RefreshControllerOptions {
  intervalMs: number;
  debounceMs?: number;
  fetchFn: (opts: { fresh: boolean }) => Promise<void>;
  isInitiallyVisible?: boolean;
}

export class VisibilityRefreshController {
  private readonly intervalMs: number;
  private readonly debounceMs: number;
  private readonly fetchFn: (opts: { fresh: boolean }) => Promise<void>;

  private documentVisible: boolean;
  private hostVisible: boolean;
  private disposed = false;
  private inFlight = false;
  private pendingCoalesced = false;
  private pendingFresh = false;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: RefreshControllerOptions) {
    this.intervalMs = Math.max(1000, options.intervalMs);
    this.debounceMs = options.debounceMs ?? 150;
    this.fetchFn = options.fetchFn;
    const initVisible = options.isInitiallyVisible ?? true;
    this.documentVisible = initVisible;
    this.hostVisible = initVisible;
  }

  get isVisible(): boolean {
    return this.documentVisible && this.hostVisible && !this.disposed;
  }

  get isInFlight(): boolean {
    return this.inFlight;
  }

  start(): void {
    if (this.disposed) return;
    if (this.isVisible) {
      this.trigger({ fresh: false, immediate: true });
    }
  }

  setDocumentVisible(visible: boolean): void {
    if (this.disposed || this.documentVisible === visible) return;
    const wasVisible = this.isVisible;
    this.documentVisible = visible;
    this.handleVisibilityChange(wasVisible);
  }

  setHostVisible(visible: boolean): void {
    if (this.disposed || this.hostVisible === visible) return;
    const wasVisible = this.isVisible;
    this.hostVisible = visible;
    this.handleVisibilityChange(wasVisible);
  }

  trigger(options?: { fresh?: boolean; immediate?: boolean }): void {
    if (this.disposed) return;
    const fresh = Boolean(options?.fresh);
    const immediate = Boolean(options?.immediate);

    if (!fresh && !this.isVisible) {
      return;
    }

    if (this.inFlight) {
      this.pendingCoalesced = true;
      if (fresh) this.pendingFresh = true;
      return;
    }

    if (immediate) {
      this.clearDebounce();
      void this.runOnce(fresh);
      return;
    }

    this.pendingFresh = this.pendingFresh || fresh;
    if (this.debounceTimer === null) {
      this.debounceTimer = setTimeout(() => {
        this.debounceTimer = null;
        const useFresh = this.pendingFresh;
        this.pendingFresh = false;
        if (!this.disposed && (useFresh || this.isVisible)) {
          void this.runOnce(useFresh);
        }
      }, this.debounceMs);
    }
  }

  dispose(): void {
    this.disposed = true;
    this.clearPoll();
    this.clearDebounce();
  }

  private handleVisibilityChange(wasVisible: boolean): void {
    if (!this.isVisible) {
      this.clearPoll();
      this.clearDebounce();
      return;
    }
    if (!wasVisible && this.isVisible) {
      this.trigger({ fresh: false, immediate: true });
    }
  }

  private async runOnce(fresh: boolean): Promise<void> {
    if (this.disposed) return;
    this.clearPoll();
    this.inFlight = true;
    try {
      await this.fetchFn({ fresh });
    } finally {
      this.inFlight = false;
      if (this.disposed) return;
      if (this.pendingCoalesced) {
        const nextFresh = this.pendingFresh;
        this.pendingCoalesced = false;
        this.pendingFresh = false;
        if (nextFresh || this.isVisible) {
          this.trigger({ fresh: nextFresh, immediate: false });
          return;
        }
      }
      this.scheduleNextPoll();
    }
  }

  private scheduleNextPoll(): void {
    this.clearPoll();
    if (!this.isVisible || this.disposed) return;
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      if (this.isVisible && !this.disposed) {
        void this.runOnce(false);
      }
    }, this.intervalMs);
  }

  private clearPoll(): void {
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }
}

export function sanitizePlainText(input: unknown, fallback = ''): string {
  if (typeof input !== 'string') return fallback;
  return input.replace(/\u0000/g, '');
}

function normalizeCompactKey(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/**
 * Deduplicates task preview vs waitReason and blocker hint segments so identical
 * waitReason text is never rendered twice in the same row or detail callout.
 */
export function buildDeduplicatedTaskCopy(params: {
  latestStep?: string | null;
  summary?: string | null;
  waitReason?: string | null;
  pendingApprovals?: number | undefined;
  pendingQuestions?: number | undefined;
}): { preview: string; waitLine: string } {
  const waitReason = sanitizePlainText(params.waitReason, '').trim();
  const latestStep = sanitizePlainText(params.latestStep, '').trim();
  const summary = sanitizePlainText(params.summary, '').trim();

  const waitParts: string[] = [];
  if (params.pendingApprovals && params.pendingApprovals > 0) {
    waitParts.push(`${params.pendingApprovals} 项待审批`);
  }
  if (params.pendingQuestions && params.pendingQuestions > 0) {
    waitParts.push(`${params.pendingQuestions} 项待回答`);
  }
  if (waitReason) {
    const normReason = normalizeCompactKey(waitReason);
    const alreadyCovered = waitParts.some(p => {
      const np = normalizeCompactKey(p);
      return np === normReason || np.includes(normReason);
    });
    if (!alreadyCovered) {
      waitParts.push(waitReason);
    }
  }
  const waitLine = waitParts.join(' · ');

  let preview = latestStep || summary;
  if (preview && waitReason) {
    const normPreview = normalizeCompactKey(preview);
    const normReason = normalizeCompactKey(waitReason);
    if (normPreview === normReason || normReason.includes(normPreview)) {
      preview = summary && normalizeCompactKey(summary) !== normReason && !normReason.includes(normalizeCompactKey(summary))
        ? summary
        : '';
    }
  }
  if (preview && waitLine) {
    const normPreview = normalizeCompactKey(preview);
    const normWaitLine = normalizeCompactKey(waitLine);
    if (normPreview === normWaitLine || normWaitLine.includes(normPreview)) {
      preview = '';
    }
  }

  return { preview, waitLine };
}

export function isSafeExternalUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
}

export function formatClockTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '—';
  const hh = String(date.getHours()).padStart(2, '0');
  const mm = String(date.getMinutes()).padStart(2, '0');
  const ss = String(date.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

export function formatExactDateTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '未知时间';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  const yyyy = date.getFullYear();
  const mm = String(date.getMonth() + 1).padStart(2, '0');
  const dd = String(date.getDate()).padStart(2, '0');
  return `${yyyy}-${mm}-${dd} ${formatClockTime(value)}`;
}

export function formatRelativeTime(value: string | number | null | undefined, nowMs = Date.now()): string {
  if (value === null || value === undefined || value === '') return '未知';
  const ts = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ts)) return '未知';
  const diffSec = Math.max(0, Math.floor((nowMs - ts) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  return formatExactDateTime(value).slice(5, 16);
}

function defaultAppRecord(app: WorkbenchAgent, label: string): AppBindingRecord {
  return {
    app,
    label,
    mode: 'auto',
    bindingStatus: 'not_found',
    bindingInvalidReason: null,
    boundPath: null,
    resolvedPath: null,
    packageFamilyName: null,
    aumid: null,
    displayVersion: null,
    verifiedAt: null,
    bridgeNote: null,
    multiInstanceNote: null,
    discovered: false,
    pathVerified: false,
    bindingSaved: false,
    processRunning: false,
    bridgeConnected: false,
    sessionsReadable: false,
    candidates: []
  };
}

/**
 * Normalizes discovery payload from either keyed map or array formats so
 * Windows host C# JSON and HTTP mock fixtures render seamlessly.
 */
export function normalizeAppsDiscovery(raw: unknown): AppsDiscoveryPayload {
  const input = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const appsRaw = input.apps;

  const lookup = (key: WorkbenchAgent, label: string): AppBindingRecord => {
    let found: unknown = undefined;
    if (Array.isArray(appsRaw)) {
      found = appsRaw.find(
        item => item && typeof item === 'object' && String((item as Record<string, unknown>).app).toLowerCase() === key
      );
    } else if (appsRaw && typeof appsRaw === 'object') {
      found = (appsRaw as Record<string, unknown>)[key];
    }
    if (!found || typeof found !== 'object') {
      return defaultAppRecord(key, label);
    }
    const rec = found as Partial<AppBindingRecord>;
    const normalizedPath = rec.selectedPath || rec.boundPath || rec.resolvedPath || null;
    const normalizedFamily = rec.selectedPackageFamilyName || rec.packageFamilyName || null;
    const normalizedAumid = rec.selectedAumid || rec.aumid || null;
    const normalizedKind = rec.selectedKind || (normalizedFamily ? 'appx' : null);
    return {
      ...defaultAppRecord(key, label),
      ...rec,
      app: key,
      label: rec.label || label,
      selectedKind: normalizedKind,
      selectedPath: normalizedPath,
      selectedPackageFamilyName: normalizedFamily,
      selectedAumid: normalizedAumid,
      boundPath: normalizedPath,
      resolvedPath: normalizedPath,
      packageFamilyName: normalizedFamily,
      aumid: normalizedAumid,
      candidates: Array.isArray(rec.candidates) ? rec.candidates : []
    };
  };

  return {
    ok: input.ok !== false,
    scannedAt: typeof input.scannedAt === 'string' ? input.scannedAt : null,
    configWarning: typeof input.configWarning === 'string' ? input.configWarning : null,
    apps: {
      codex: lookup('codex', 'Codex Desktop'),
      antigravity: lookup('antigravity', 'Antigravity'),
      claude: lookup('claude', 'Claude')
    },
    claudeDesktop:
      input.claudeDesktop && typeof input.claudeDesktop === 'object'
        ? (input.claudeDesktop as AppBindingRecord)
        : null,
    claudeEnv:
      input.claudeEnv && typeof input.claudeEnv === 'object'
        ? (input.claudeEnv as NonNullable<AppsDiscoveryPayload['claudeEnv']>)
        : null,
    error: typeof input.error === 'string' ? input.error : null
  };
}
