import path from 'node:path';
import type {
  ButlerOverview,
  ButlerProjectOption,
  ButlerProvider,
  ButlerThreadCard,
} from '../../shared/butler.js';
import type { CodexBridge } from '../codex-bridge.js';
import type { RecentNotifications } from '../recent-notifications.js';
import { readCatalogue } from '../providers/antigravity/catalog.js';
import { readAntigravityHistory } from '../providers/antigravity/history.js';
import { isHiddenSwarmAntigravityTitle } from '../providers/antigravity/side-conversations.js';
import { defaultConfigPath, installationEnabled, loadConfig, readHeartbeat, readJournal } from '../providers/antigravity/state.js';
import { discoverClaude } from '../providers/claude/discovery.js';
import { readClaudeHistory } from '../providers/claude/history.js';
import type { ButlerStore, StoredConversation, StoredMessageInput } from './store.js';

export interface ChatGptButlerHook {
  listPassive(): Promise<{ ready: boolean; rows: Array<{ id: string; title: string; status: string; updatedAt: string; active?: boolean }> }>;
  send(input: { conversationId?: string; text: string; model?: string }): Promise<{ conversationId: string }>;
}

export interface ClaudeButlerHook {
  send(input: { conversationId: string; text: string; model?: string; effort?: string }): Promise<{ conversationId: string; runId?: string }>;
  create(input: { wslPath: string; projectId?: string; text: string; model?: string; effort?: string }): Promise<{ conversationId: string; is_error: boolean }>;
  listProjects(): Promise<Array<{ id: string; name: string; path: string; wslPath: string }>>;
}

export interface ButlerIndexerDeps {
  store: ButlerStore;
  codexBridge: CodexBridge;
  recentNotifications: RecentNotifications;
  antigravityConfigPath?: string;
  claudeHook?: ClaudeButlerHook;
  chatGptHook?: ChatGptButlerHook;
  clock?: () => number;
}

function asObj(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : {};
}

function asStr(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function toIso(value: unknown, fallback: string): string {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const ms = value > 1e12 ? value : value * 1000;
    return new Date(ms).toISOString();
  }
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

function extractCodexItemText(item: Record<string, unknown>): { role: 'user' | 'assistant' | 'system'; text: string } | null {
  const type = asStr(item.type);
  if (type === 'userMessage') {
    const content = Array.isArray(item.content) ? item.content : [];
    const parts = content.map(c => asStr(asObj(c).text)).filter(Boolean);
    const text = parts.join('\n') || asStr(item.text);
    return text ? { role: 'user', text } : null;
  }
  if (type === 'agentMessage') {
    const text = asStr(item.text);
    return text ? { role: 'assistant', text } : null;
  }
  return null;
}

export class ButlerIndexer {
  private lastRefreshAt = 0;
  private inflight: Promise<ButlerOverview> | undefined;
  private cachedProjects: ButlerProjectOption[] = [];
  private providerHealth: ButlerOverview['providers'] = {
    codex: { ready: false, count: 0, running: 0 },
    antigravity: { ready: false, count: 0, running: 0 },
    claude: { ready: false, count: 0, running: 0 },
    chatgpt: { ready: false, count: 0, running: 0 },
  };

  constructor(private readonly deps: ButlerIndexerDeps) {}

  private now() {
    return (this.deps.clock ?? Date.now)();
  }

  getProjects(): ButlerProjectOption[] {
    return this.cachedProjects;
  }

  async refresh(force = false): Promise<ButlerOverview> {
    if (this.inflight) return this.inflight;
    if (!force && this.lastRefreshAt && this.now() - this.lastRefreshAt < 10_000) {
      return this.buildOverview();
    }
    this.inflight = this.runRefresh().finally(() => {
      this.inflight = undefined;
    });
    return this.inflight;
  }

  private async runRefresh(): Promise<ButlerOverview> {
    const nowIso = new Date(this.now()).toISOString();
    const projects: ButlerProjectOption[] = [];
    const hiddenAg = this.deps.store.getHiddenIds('antigravity');
    const hiddenClaude = this.deps.store.getHiddenIds('claude');

    await Promise.allSettled([
      this.indexAntigravity(nowIso, hiddenAg, projects),
      this.indexClaude(nowIso, hiddenClaude, projects),
      this.indexCodex(nowIso, projects),
      this.indexChatGpt(nowIso),
    ]);

    this.cachedProjects = projects;
    this.lastRefreshAt = this.now();
    return this.buildOverview();
  }

  private async indexAntigravity(nowIso: string, hiddenIds: Set<string>, projects: ButlerProjectOption[]) {
    try {
      const cfgPath = this.deps.antigravityConfigPath ?? defaultConfigPath();
      const config = await loadConfig(cfgPath).catch(() => undefined);
      if (!config || !await installationEnabled(config)) {
        this.providerHealth.antigravity = { ready: false, count: 0, running: 0, note: '桌面桥未启用' };
        return;
      }
      const now = this.now();
      const [journal, heartbeat, catalogue] = await Promise.all([
        readJournal(config.directory, now, config.enabledAt).catch(() => new Map()),
        readHeartbeat(config.directory, now).catch(() => undefined),
        readCatalogue(config).catch(() => ({ items: new Map(), indexing: false })),
      ]);
      if (heartbeat?.createProjects) {
        for (const proj of heartbeat.createProjects.values()) {
          projects.push({ provider: 'antigravity', id: proj.id, name: proj.name });
        }
      }
      const allIds = new Set<string>([...catalogue.items.keys(), ...journal.keys()]);
      const rows: Array<{ id: string; title: string; project?: string; status: StoredConversation['status']; updatedAt: string }> = [];
      let running = 0;
      for (const id of allIds) {
        if (hiddenIds.has(id.toLowerCase())) continue;
        const cat = catalogue.items.get(id);
        const obs = journal.get(id);
        const title = cat?.title?.trim() || '';
        if (isHiddenSwarmAntigravityTitle(title)) continue;
        if (!title && !obs) continue;
        const status: StoredConversation['status'] = obs?.status === 'running' ? 'running' : 'idle';
        if (status === 'running') running++;
        const updatedAt = obs?.updatedAt && (!cat?.updatedAt || obs.updatedAt > cat.updatedAt)
          ? obs.updatedAt : (cat?.updatedAt ?? nowIso);
        rows.push({
          id: id.toLowerCase(),
          title: title || `Antigravity ${id.slice(0, 8)}`,
          ...(cat?.project?.name ? { project: cat.project.name } : {}),
          status,
          updatedAt,
        });
      }
      rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      let deepCount = 0;
      for (const row of rows.slice(0, 40)) {
        const existing = this.deps.store.getConversation('antigravity', row.id);
        const sig = `${row.updatedAt}:${row.status}`;
        const needsHistory = deepCount < 10 && existing?.lastSignature !== sig;
        let summary = existing?.summary;
        let indexedOk = false;
        if (needsHistory) {
          deepCount++;
          const page = await readAntigravityHistory(config.transcriptRoot, row.id, { limit: 16 }).catch(() => undefined);
          if (page) {
            indexedOk = true;
            if (page.items?.length) {
              const msgs: StoredMessageInput[] = [];
              for (const item of page.items) {
                if ((item.kind === 'user' || item.kind === 'assistant') && item.text.trim()) {
                  msgs.push({
                    id: item.id,
                    provider: 'antigravity',
                    conversationId: row.id,
                    role: item.kind,
                    ...(item.createdAt ? { createdAt: item.createdAt } : {}),
                    text: item.text,
                  });
                }
              }
              if (msgs.length) {
                this.deps.store.upsertMessages(msgs);
                const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
                const lastUser = [...msgs].reverse().find(m => m.role === 'user');
                summary = (lastAssistant?.text ?? lastUser?.text ?? '').replace(/\s+/g, ' ').slice(0, 160);
              }
            }
          }
        }
        this.deps.store.upsertConversation({
          provider: 'antigravity',
          conversationId: row.id,
          title: row.title,
          ...(row.project ? { project: row.project } : {}),
          status: row.status,
          updatedAt: row.updatedAt,
          ...(indexedOk ? { lastIndexedAt: nowIso, lastSignature: sig } : {}),
          ...(summary ? { summary } : {}),
          pendingCount: 0,
        });
      }
      this.providerHealth.antigravity = {
        ready: Boolean(heartbeat),
        count: rows.length,
        running,
        ...(heartbeat ? {} : { note: '桌面离线，仅保留历史缓存' }),
      };
    } catch {
      this.providerHealth.antigravity = { ready: false, count: 0, running: 0, note: '读取失败' };
    }
  }

  private async indexClaude(nowIso: string, hiddenIds: Set<string>, projects: ButlerProjectOption[]) {
    try {
      const sessions = await discoverClaude({ now: this.now() });
      const seenProjects = new Set<string>();
      let running = 0;
      let deepCount = 0;
      const visible = sessions.filter(s => !hiddenIds.has(s.id.toLowerCase()));
      for (const s of visible) {
        if (!seenProjects.has(s.project.wslPath)) {
          seenProjects.add(s.project.wslPath);
          projects.push({
            provider: 'claude',
            id: s.project.id,
            name: s.project.name,
            cwd: s.project.path,
            wslPath: s.project.wslPath,
          });
        }
        if (s.externalRunning) running++;
      }
      for (const s of visible.slice(0, 35)) {
        const id = s.id.toLowerCase();
        const status: StoredConversation['status'] = s.externalRunning ? 'running' : 'idle';
        const existing = this.deps.store.getConversation('claude', id);
        const sig = `${s.updatedAt}:${s.size ?? 0}:${status}`;
        const needsHistory = deepCount < 10 && existing?.lastSignature !== sig;
        let summary = existing?.summary;
        let indexedOk = false;
        if (needsHistory) {
          deepCount++;
          const page = await readClaudeHistory(s.file, { limit: 16, latest: s.latest }).catch(() => undefined);
          if (page) {
            indexedOk = true;
            if (page.items?.length) {
              const msgs: StoredMessageInput[] = [];
              for (const item of page.items) {
                if ((item.kind === 'user' || item.kind === 'assistant') && item.text.trim()) {
                  msgs.push({
                    id: item.id,
                    provider: 'claude',
                    conversationId: id,
                    role: item.kind,
                    ...(item.createdAt ? { createdAt: item.createdAt } : {}),
                    text: item.text,
                  });
                }
              }
              if (msgs.length) {
                this.deps.store.upsertMessages(msgs);
                const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
                const lastUser = [...msgs].reverse().find(m => m.role === 'user');
                summary = (lastAssistant?.text ?? lastUser?.text ?? '').replace(/\s+/g, ' ').slice(0, 160);
              }
            }
          }
        }
        this.deps.store.upsertConversation({
          provider: 'claude',
          conversationId: id,
          title: s.title || `Claude ${id.slice(0, 8)}`,
          project: s.project.name,
          cwd: s.project.path,
          wslPath: s.project.wslPath,
          status,
          updatedAt: s.updatedAt,
          ...(indexedOk ? { lastIndexedAt: nowIso, lastSignature: sig } : {}),
          ...(summary ? { summary } : {}),
          pendingCount: 0,
        });
      }
      this.providerHealth.claude = { ready: true, count: visible.length, running };
    } catch {
      this.providerHealth.claude = { ready: false, count: 0, running: 0, note: 'WSL Claude 暂不可达' };
    }
  }

  private async indexCodex(nowIso: string, projects: ButlerProjectOption[]) {
    try {
      if (this.deps.codexBridge.getStatus() !== 'ready') {
        this.providerHealth.codex = { ready: false, count: 0, running: 0, note: 'Codex Desktop 未连接' };
        return;
      }
      const res = asObj(await this.deps.codexBridge.request('thread/list', {
        limit: 30,
        sortKey: 'updated_at',
        sortDirection: 'desc',
        useStateDbOnly: true,
        archived: false,
      }));
      const list = Array.isArray(res.data) ? res.data.map(asObj) : [];
      const seenCwds = new Set<string>();
      let running = 0;
      let deepCount = 0;
      for (const row of list) {
        const id = asStr(row.id);
        if (!id) continue;
        const cwd = asStr(row.cwd);
        const project = cwd ? path.basename(cwd) || cwd : undefined;
        if (cwd && !seenCwds.has(cwd.toLowerCase())) {
          seenCwds.add(cwd.toLowerCase());
          projects.push({ provider: 'codex', id: cwd, name: project || cwd, cwd });
        }
        const statusRaw = asStr(asObj(row.status).type || row.status);
        const status: StoredConversation['status'] = statusRaw === 'active' || statusRaw === 'running' ? 'running' : 'idle';
        if (status === 'running') running++;
        const updatedAt = toIso(row.updatedAt ?? row.updated_at, nowIso);
        const title = asStr(row.name) || asStr(row.title) || asStr(row.preview).slice(0, 80) || `Codex ${id.slice(0, 8)}`;
        const existing = this.deps.store.getConversation('codex', id);
        const sig = `${updatedAt}:${status}`;
        const needsHistory = deepCount < 8 && existing?.lastSignature !== sig;
        let summary = existing?.summary;
        let indexedOk = false;
        if (needsHistory) {
          deepCount++;
          const rawRes = await this.deps.codexBridge.request('thread/items/list', {
            threadId: id,
            limit: 16,
          }).catch(() => undefined);
          if (rawRes !== undefined) {
            indexedOk = true;
            const itemsRes = asObj(rawRes);
            const items = Array.isArray(itemsRes.data) ? itemsRes.data.map(asObj)
              : Array.isArray(itemsRes.items) ? itemsRes.items.map(asObj) : [];
            const msgs: StoredMessageInput[] = [];
            for (let i = 0; i < items.length; i++) {
              const parsed = extractCodexItemText(items[i]!);
              if (!parsed) continue;
              msgs.push({
                id: asStr(items[i]!.id) || `idx-${i}`,
                provider: 'codex',
                conversationId: id,
                role: parsed.role,
                ...(items[i]!.createdAt ? { createdAt: toIso(items[i]!.createdAt, updatedAt) } : { createdAt: updatedAt }),
                text: parsed.text,
              });
            }
            if (msgs.length) {
              this.deps.store.upsertMessages(msgs);
              const lastAssistant = [...msgs].reverse().find(m => m.role === 'assistant');
              const lastUser = [...msgs].reverse().find(m => m.role === 'user');
              summary = (lastAssistant?.text ?? lastUser?.text ?? '').replace(/\s+/g, ' ').slice(0, 160);
            }
          }
        }
        this.deps.store.upsertConversation({
          provider: 'codex',
          conversationId: id,
          title,
          ...(project ? { project } : {}),
          ...(cwd ? { cwd } : {}),
          status,
          updatedAt,
          ...(indexedOk ? { lastIndexedAt: nowIso, lastSignature: sig } : {}),
          ...(summary ? { summary } : {}),
          pendingCount: 0,
        });
      }
      this.providerHealth.codex = { ready: true, count: list.length, running };
    } catch {
      this.providerHealth.codex = { ready: false, count: 0, running: 0, note: '读取 Codex 列表失败' };
    }
  }

  private async indexChatGpt(nowIso: string) {
    if (!this.deps.chatGptHook) {
      this.providerHealth.chatgpt = { ready: false, count: 0, running: 0, note: '未接入' };
      return;
    }
    try {
      const snap = await this.deps.chatGptHook.listPassive();
      let running = 0;
      for (const row of snap.rows.slice(0, 25)) {
        const status: StoredConversation['status'] = row.status === 'running' ? 'running' : 'idle';
        if (status === 'running') running++;
        this.deps.store.upsertConversation({
          provider: 'chatgpt',
          conversationId: row.id,
          title: row.title || `ChatGPT ${row.id.slice(0, 8)}`,
          status,
          updatedAt: row.updatedAt || nowIso,
          pendingCount: 0,
        });
      }
      this.providerHealth.chatgpt = {
        ready: snap.ready,
        count: snap.rows.length,
        running,
        note: snap.ready ? '仅被动观察侧栏，不自动切页' : '桌面 ChatGPT 未就绪',
      };
    } catch {
      this.providerHealth.chatgpt = { ready: false, count: 0, running: 0, note: '桌面 ChatGPT 不可用' };
    }
  }

  buildOverview(): ButlerOverview {
    const all = this.deps.store.listConversations(120);
    const unread = this.deps.recentNotifications.unreadItems();
    const approvalMap = new Map<string, number>();
    const failedKeys = new Set<string>();
    const completedKeys = new Set<string>();
    for (const item of unread) {
      const key = `${item.provider}:${item.conversationId}`;
      if (item.kind === 'approval') approvalMap.set(key, (approvalMap.get(key) ?? 0) + 1);
      else if (item.kind === 'failed') failedKeys.add(key);
      else if (item.kind === 'completed') completedKeys.add(key);
    }

    const approvals: ButlerThreadCard[] = [];
    const running: ButlerThreadCard[] = [];
    const recentCompleted: ButlerThreadCard[] = [];
    const attention: ButlerThreadCard[] = [];
    const cutoff24h = new Date(this.now() - 24 * 60 * 60_000).toISOString();

    for (const conv of all) {
      const key = `${conv.provider}:${conv.conversationId}`;
      const pending = approvalMap.get(key) ?? conv.pendingCount;
      const card: ButlerThreadCard = {
        provider: conv.provider,
        conversationId: conv.conversationId,
        title: conv.title,
        ...(conv.project ? { project: conv.project } : {}),
        status: pending > 0 ? 'waiting' : failedKeys.has(key) ? 'error' : conv.status,
        updatedAt: conv.updatedAt,
        ...(conv.summary ? { summary: conv.summary } : {}),
        ...(pending > 0 ? { pendingCount: pending } : {}),
      };
      if (pending > 0 || card.status === 'waiting') approvals.push(card);
      else if (card.status === 'error') attention.push(card);
      else if (card.status === 'running') running.push(card);
      else if (completedKeys.has(key) || conv.updatedAt >= cutoff24h) {
        if (recentCompleted.length < 15) recentCompleted.push(card);
      }
    }

    const stats = this.deps.store.stats();
    return {
      updatedAt: new Date(this.now()).toISOString(),
      indexedConversations: stats.conversations,
      indexedMessages: stats.messages,
      sections: {
        approvals: approvals.slice(0, 12),
        running: running.slice(0, 15),
        recentCompleted: recentCompleted.slice(0, 15),
        attention: attention.slice(0, 12),
      },
      providers: { ...this.providerHealth },
    };
  }
}
