import { mkdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type {
  ButlerActionProposal,
  ButlerBrain,
  ButlerBrainMode,
  ButlerCitation,
  ButlerClaudeEffort,
  ButlerConfig,
  ButlerDispatchReceipt,
  ButlerMood,
  ButlerProvider,
  ButlerTurn,
} from '../../shared/butler.js';

type SqliteStatement = {
  run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
  get(...params: unknown[]): Record<string, unknown> | undefined;
  all(...params: unknown[]): Array<Record<string, unknown>>;
};

type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
};

const require = createRequire(import.meta.url);

function openDatabase(filePath: string): SqliteDatabase {
  const mod = require('node:sqlite') as { DatabaseSync: new (p: string) => SqliteDatabase };
  return new mod.DatabaseSync(filePath);
}

const CJK_RUN = /[\u3400-\u9fff\uf900-\ufaff]{2,}/g;
const ASCII_TOKEN = /[A-Za-z0-9][A-Za-z0-9._:/+-]{0,63}/g;

/**
 * Convert mixed Chinese + technical ASCII text into FTS5-friendly search tokens.
 * Pre-splits CJK runs into overlapping bigrams so 2-character Chinese terms
 * (e.g. "实验") achieve 100% recall under SQLite's unicode61 tokenizer.
 */
export function toSearchTokens(input: string): string {
  const clean = input.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  const tokens: string[] = [];
  for (const match of clean.matchAll(CJK_RUN)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i++) {
      tokens.push(run.slice(i, i + 2));
    }
  }
  for (const match of clean.matchAll(ASCII_TOKEN)) {
    const raw = match[0].toLowerCase();
    tokens.push(raw);
    if (/[._:/+-]/.test(raw)) {
      for (const part of raw.split(/[._:/+-]+/)) {
        if (part.length >= 2) tokens.push(part);
      }
    }
  }
  // Keep standalone single CJK chars only if the entire query/input has no bigrams.
  if (!tokens.length) {
    const singleCjk = clean.match(/[\u3400-\u9fff\uf900-\ufaff]/g);
    if (singleCjk) tokens.push(...singleCjk);
  }
  return tokens.join(' ');
}

export function buildFtsMatchQuery(query: string): string {
  const raw = query.replace(/\s+/g, ' ').trim();
  if (!raw) return '';
  const unique = new Set<string>();
  for (const match of raw.matchAll(CJK_RUN)) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i++) {
      unique.add(run.slice(i, i + 2));
    }
  }
  for (const match of raw.matchAll(ASCII_TOKEN)) {
    const tok = match[0].toLowerCase();
    if (tok.length >= 2) unique.add(tok);
  }
  const terms = [...unique].slice(0, 12).map(term => '"' + term.replace(/"/g, '""') + '"');
  return terms.join(' OR ');
}

export interface StoredConversation {
  provider: ButlerProvider;
  conversationId: string;
  title: string;
  project?: string;
  cwd?: string;
  wslPath?: string;
  status: 'running' | 'waiting' | 'idle' | 'error';
  updatedAt: string;
  lastIndexedAt?: string;
  lastSignature?: string;
  summary?: string;
  pendingCount: number;
}

export interface StoredMessageInput {
  id: string;
  provider: ButlerProvider;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  createdAt?: string;
  text: string;
}

export interface SearchEvidenceHit {
  provider: ButlerProvider;
  conversationId: string;
  title: string;
  project?: string;
  role: 'user' | 'assistant' | 'system';
  createdAt?: string;
  text: string;
  score: number;
}

const DEFAULT_CONFIG: ButlerConfig = {
  personaEnabled: true,
  ttsEnabled: false,
  defaultBrainMode: 'auto',
};

export class ButlerStore {
  private readonly db: SqliteDatabase;
  private ftsAvailable = false;
  private hiddenIdsCache: Partial<Record<'claude' | 'antigravity', Set<string>>> = {};

  constructor(filePath: string) {
    if (filePath !== ':memory:') {
      mkdirSync(path.dirname(filePath), { recursive: true });
    }
    this.db = openDatabase(filePath);
    this.init();
  }

  private init() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS conversations (
        provider TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        title TEXT NOT NULL,
        project TEXT,
        cwd TEXT,
        wsl_path TEXT,
        status TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_indexed_at TEXT,
        last_signature TEXT,
        summary TEXT,
        pending_count INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (provider, conversation_id)
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated
        ON conversations (updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        rowid INTEGER PRIMARY KEY AUTOINCREMENT,
        msg_key TEXT NOT NULL UNIQUE,
        provider TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL,
        created_at TEXT,
        raw_text TEXT NOT NULL,
        search_text TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conv
        ON messages (provider, conversation_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS butler_turns (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        role TEXT NOT NULL,
        text TEXT NOT NULL,
        at TEXT NOT NULL,
        brain TEXT,
        effort TEXT,
        route_reason TEXT,
        mood TEXT,
        citations_json TEXT,
        proposal_json TEXT
      );

      CREATE TABLE IF NOT EXISTS butler_plans (
        plan_id TEXT PRIMARY KEY,
        turn_id TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        receipt_json TEXT
      );
    `);

    try {
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
          search_text,
          content='messages',
          content_rowid='rowid',
          tokenize='unicode61'
        );
        CREATE TRIGGER IF NOT EXISTS messages_ai AFTER INSERT ON messages BEGIN
          INSERT INTO messages_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS messages_ad AFTER DELETE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
        END;
        CREATE TRIGGER IF NOT EXISTS messages_au AFTER UPDATE ON messages BEGIN
          INSERT INTO messages_fts(messages_fts, rowid, search_text) VALUES ('delete', old.rowid, old.search_text);
          INSERT INTO messages_fts(rowid, search_text) VALUES (new.rowid, new.search_text);
        END;
      `);
      this.ftsAvailable = true;
    } catch {
      this.ftsAvailable = false;
    }
  }

  close() {
    this.db.close();
  }

  private invalidateHiddenCache(key: string) {
    if (key === 'hidden_claude_ids' || key === 'claude_session_id') delete this.hiddenIdsCache.claude;
    if (key === 'hidden_antigravity_ids' || key === 'ag_conversation_id') delete this.hiddenIdsCache.antigravity;
  }

  getMeta(key: string): string | undefined {
    const row = this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
    return typeof row?.value === 'string' ? row.value : undefined;
  }

  setMeta(key: string, value: string) {
    this.db.prepare('INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, value);
    this.invalidateHiddenCache(key);
  }

  deleteMeta(key: string) {
    this.db.prepare('DELETE FROM meta WHERE key = ?').run(key);
    this.invalidateHiddenCache(key);
  }

  getHiddenIds(provider: 'claude' | 'antigravity'): Set<string> {
    const cached = this.hiddenIdsCache[provider];
    if (cached) return cached;
    const raw = this.getMeta(`hidden_${provider}_ids`);
    const ids = new Set<string>();
    const active = this.getMeta(provider === 'claude' ? 'claude_session_id' : 'ag_conversation_id');
    if (active) ids.add(active.toLowerCase());
    if (raw) {
      try {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const item of parsed) if (typeof item === 'string' && item) ids.add(item.toLowerCase());
        }
      } catch { /* ignore */ }
    }
    this.hiddenIdsCache[provider] = ids;
    return ids;
  }

  registerHiddenId(provider: 'claude' | 'antigravity', id: string) {
    const normalized = id.toLowerCase();
    const current = new Set(this.getHiddenIds(provider));
    current.add(normalized);
    this.setMeta(`hidden_${provider}_ids`, JSON.stringify([...current].slice(-64)));
    // Purge any accidental indexed entries for this butler-owned conversation.
    this.db.prepare('DELETE FROM messages WHERE provider = ? AND conversation_id = ?').run(provider, normalized);
    this.db.prepare('DELETE FROM conversations WHERE provider = ? AND conversation_id = ?').run(provider, normalized);
  }

  getConfig(): ButlerConfig {
    const raw = this.getMeta('config');
    if (!raw) return { ...DEFAULT_CONFIG };
    try {
      const parsed = JSON.parse(raw) as Partial<ButlerConfig>;
      return {
        personaEnabled: typeof parsed.personaEnabled === 'boolean' ? parsed.personaEnabled : DEFAULT_CONFIG.personaEnabled,
        ttsEnabled: typeof parsed.ttsEnabled === 'boolean' ? parsed.ttsEnabled : DEFAULT_CONFIG.ttsEnabled,
        defaultBrainMode: parsed.defaultBrainMode === 'claude' || parsed.defaultBrainMode === 'antigravity'
          ? parsed.defaultBrainMode : 'auto',
      };
    } catch {
      return { ...DEFAULT_CONFIG };
    }
  }

  updateConfig(patch: Partial<ButlerConfig>): ButlerConfig {
    const next: ButlerConfig = {
      ...this.getConfig(),
      ...(typeof patch.personaEnabled === 'boolean' ? { personaEnabled: patch.personaEnabled } : {}),
      ...(typeof patch.ttsEnabled === 'boolean' ? { ttsEnabled: patch.ttsEnabled } : {}),
      ...(patch.defaultBrainMode === 'auto' || patch.defaultBrainMode === 'claude' || patch.defaultBrainMode === 'antigravity'
        ? { defaultBrainMode: patch.defaultBrainMode } : {}),
    };
    this.setMeta('config', JSON.stringify(next));
    return next;
  }

  upsertConversation(conv: StoredConversation) {
    this.db.prepare(`
      INSERT INTO conversations (
        provider, conversation_id, title, project, cwd, wsl_path,
        status, updated_at, last_indexed_at, last_signature, summary, pending_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(provider, conversation_id) DO UPDATE SET
        title = excluded.title,
        project = COALESCE(excluded.project, conversations.project),
        cwd = COALESCE(excluded.cwd, conversations.cwd),
        wsl_path = COALESCE(excluded.wsl_path, conversations.wsl_path),
        status = excluded.status,
        updated_at = excluded.updated_at,
        last_indexed_at = COALESCE(excluded.last_indexed_at, conversations.last_indexed_at),
        last_signature = COALESCE(excluded.last_signature, conversations.last_signature),
        summary = COALESCE(excluded.summary, conversations.summary),
        pending_count = excluded.pending_count
    `).run(
      conv.provider,
      conv.conversationId,
      conv.title,
      conv.project ?? null,
      conv.cwd ?? null,
      conv.wslPath ?? null,
      conv.status,
      conv.updatedAt,
      conv.lastIndexedAt ?? null,
      conv.lastSignature ?? null,
      conv.summary ?? null,
      conv.pendingCount,
    );
  }

  getConversation(provider: ButlerProvider, conversationId: string): StoredConversation | undefined {
    const row = this.db.prepare('SELECT * FROM conversations WHERE provider = ? AND conversation_id = ?')
      .get(provider, conversationId);
    return row ? mapConversation(row) : undefined;
  }

  listConversations(limit = 200): StoredConversation[] {
    const rows = this.db.prepare('SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?').all(limit);
    return rows.map(mapConversation);
  }

  findConversations(query: string, provider?: ButlerProvider, limit = 8): StoredConversation[] {
    const clean = query.trim().toLowerCase();
    const all = this.listConversations(300).filter(c => !provider || c.provider === provider);
    if (!clean) return all.slice(0, limit);
    const terms = clean.split(/\s+/).filter(Boolean);
    const scored = all.map(conv => {
      const hay = `${conv.title} ${conv.project ?? ''} ${conv.summary ?? ''} ${conv.conversationId}`.toLowerCase();
      let score = 0;
      if (conv.conversationId.toLowerCase().startsWith(clean)) score += 100;
      if (conv.title.toLowerCase().includes(clean)) score += 50;
      for (const t of terms) {
        if (hay.includes(t)) score += 10;
      }
      return { conv, score };
    }).filter(x => x.score > 0);
    scored.sort((a, b) => b.score - a.score || b.conv.updatedAt.localeCompare(a.conv.updatedAt));
    return scored.slice(0, limit).map(x => x.conv);
  }

  upsertMessages(items: StoredMessageInput[]) {
    if (!items.length) return;
    const stmt = this.db.prepare(`
      INSERT INTO messages (msg_key, provider, conversation_id, role, created_at, raw_text, search_text)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(msg_key) DO UPDATE SET
        created_at = COALESCE(excluded.created_at, messages.created_at),
        raw_text = excluded.raw_text,
        search_text = excluded.search_text
    `);
    this.db.exec('BEGIN');
    try {
      for (const item of items) {
        const text = item.text.trim().slice(0, 6000);
        if (!text) continue;
        const msgKey = `${item.provider}:${item.conversationId}:${item.id}`;
        stmt.run(msgKey, item.provider, item.conversationId, item.role, item.createdAt ?? null, text, toSearchTokens(text));
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  stats(): { conversations: number; messages: number } {
    const c = this.db.prepare('SELECT COUNT(*) AS n FROM conversations').get();
    const m = this.db.prepare('SELECT COUNT(*) AS n FROM messages').get();
    return { conversations: Number(c?.n ?? 0), messages: Number(m?.n ?? 0) };
  }

  searchEvidence(query: string, limit = 8, provider?: ButlerProvider): SearchEvidenceHit[] {
    const matchExpr = buildFtsMatchQuery(query);
    if (this.ftsAvailable && matchExpr) {
      try {
        const sql = `
          SELECT m.provider, m.conversation_id, m.role, m.created_at, m.raw_text,
                 c.title, c.project, bm25(messages_fts) AS rank
          FROM messages_fts
          JOIN messages m ON m.rowid = messages_fts.rowid
          LEFT JOIN conversations c ON c.provider = m.provider AND c.conversation_id = m.conversation_id
          WHERE messages_fts MATCH ?
          ${provider ? 'AND m.provider = ?' : ''}
          ORDER BY rank ASC, COALESCE(m.created_at, c.updated_at, '') DESC
          LIMIT ?
        `;
        const rows = provider
          ? this.db.prepare(sql).all(matchExpr, provider, limit)
          : this.db.prepare(sql).all(matchExpr, limit);
        if (rows.length) {
          return rows.map(r => ({
            provider: String(r.provider) as ButlerProvider,
            conversationId: String(r.conversation_id),
            title: String(r.title || `${String(r.provider)} ${String(r.conversation_id).slice(0, 8)}`),
            ...(typeof r.project === 'string' && r.project ? { project: r.project } : {}),
            role: (r.role === 'user' || r.role === 'assistant' ? r.role : 'system') as 'user' | 'assistant' | 'system',
            ...(typeof r.created_at === 'string' && r.created_at ? { createdAt: r.created_at } : {}),
            text: String(r.raw_text ?? ''),
            score: typeof r.rank === 'number' ? -r.rank : 1,
          }));
        }
      } catch { /* fall back to LIKE scan */ }
    }
    const clean = query.trim();
    if (!clean) return [];
    const like = `%${clean.slice(0, 40)}%`;
    const rows = this.db.prepare(`
      SELECT m.provider, m.conversation_id, m.role, m.created_at, m.raw_text, c.title, c.project
      FROM messages m
      LEFT JOIN conversations c ON c.provider = m.provider AND c.conversation_id = m.conversation_id
      WHERE m.raw_text LIKE ? ${provider ? 'AND m.provider = ?' : ''}
      ORDER BY COALESCE(m.created_at, c.updated_at, '') DESC
      LIMIT ?
    `).all(...(provider ? [like, provider, limit] : [like, limit]));
    return rows.map(r => ({
      provider: String(r.provider) as ButlerProvider,
      conversationId: String(r.conversation_id),
      title: String(r.title || `${String(r.provider)} ${String(r.conversation_id).slice(0, 8)}`),
      ...(typeof r.project === 'string' && r.project ? { project: r.project } : {}),
      role: (r.role === 'user' || r.role === 'assistant' ? r.role : 'system') as 'user' | 'assistant' | 'system',
      ...(typeof r.created_at === 'string' && r.created_at ? { createdAt: r.created_at } : {}),
      text: String(r.raw_text ?? ''),
      score: 1,
    }));
  }

  recentMessages(provider: ButlerProvider, conversationId: string, limit = 6): Array<{ role: string; text: string; createdAt?: string }> {
    const rows = this.db.prepare(`
      SELECT role, raw_text, created_at FROM messages
      WHERE provider = ? AND conversation_id = ?
      ORDER BY rowid DESC LIMIT ?
    `).all(provider, conversationId, limit);
    return rows.reverse().map(r => ({
      role: String(r.role),
      text: String(r.raw_text),
      ...(typeof r.created_at === 'string' && r.created_at ? { createdAt: r.created_at } : {}),
    }));
  }

  addTurn(turn: ButlerTurn) {
    this.db.prepare(`
      INSERT INTO butler_turns (id, role, text, at, brain, effort, route_reason, mood, citations_json, proposal_json)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      turn.id,
      turn.role,
      turn.text,
      turn.at,
      turn.brain ?? null,
      turn.effort ?? null,
      turn.routeReason ?? null,
      turn.mood ?? null,
      turn.citations ? JSON.stringify(turn.citations) : null,
      turn.proposal ? JSON.stringify(turn.proposal) : null,
    );
  }

  updateTurnProposal(turnId: string, proposal: ButlerActionProposal) {
    this.db.prepare('UPDATE butler_turns SET proposal_json = ? WHERE id = ?')
      .run(JSON.stringify(proposal), turnId);
  }

  listTurns(limit = 60): ButlerTurn[] {
    const rows = this.db.prepare('SELECT * FROM butler_turns ORDER BY seq DESC LIMIT ?').all(limit);
    return rows.reverse().map(mapTurn);
  }

  getTurn(id: string): ButlerTurn | undefined {
    const row = this.db.prepare('SELECT * FROM butler_turns WHERE id = ?').get(id);
    return row ? mapTurn(row) : undefined;
  }

  clearTurns() {
    this.db.exec('DELETE FROM butler_turns; DELETE FROM butler_plans;');
  }

  savePlan(turnId: string, proposal: ButlerActionProposal) {
    this.db.prepare(`
      INSERT INTO butler_plans (plan_id, turn_id, payload_json, status, created_at, expires_at, receipt_json)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(plan_id) DO UPDATE SET
        payload_json = excluded.payload_json,
        status = excluded.status,
        receipt_json = excluded.receipt_json
    `).run(
      proposal.planId,
      turnId,
      JSON.stringify(proposal),
      proposal.status,
      proposal.createdAt,
      proposal.expiresAt,
      proposal.receipt ? JSON.stringify(proposal.receipt) : null,
    );
  }

  getPlan(planId: string): { turnId: string; proposal: ButlerActionProposal } | undefined {
    const row = this.db.prepare('SELECT turn_id, payload_json, status, receipt_json FROM butler_plans WHERE plan_id = ?').get(planId);
    if (!row || typeof row.payload_json !== 'string') return undefined;
    try {
      const proposal = JSON.parse(row.payload_json) as ButlerActionProposal;
      proposal.status = String(row.status) as ButlerActionProposal['status'];
      if (typeof row.receipt_json === 'string') {
        proposal.receipt = JSON.parse(row.receipt_json) as ButlerDispatchReceipt;
      }
      return { turnId: String(row.turn_id), proposal };
    } catch {
      return undefined;
    }
  }

  claimPlan(planId: string, nowIso: string): { turnId: string; proposal: ButlerActionProposal } | null {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const existing = this.getPlan(planId);
      if (!existing) { this.db.exec('COMMIT'); return null; }
      if (existing.proposal.status !== 'pending') { this.db.exec('COMMIT'); return null; }
      if (existing.proposal.expiresAt <= nowIso) {
        existing.proposal.status = 'expired';
        this.db.prepare('UPDATE butler_plans SET status = ?, payload_json = ? WHERE plan_id = ?')
          .run('expired', JSON.stringify(existing.proposal), planId);
        this.updateTurnProposal(existing.turnId, existing.proposal);
        this.db.exec('COMMIT');
        return null;
      }
      existing.proposal.status = 'dispatching';
      this.db.prepare('UPDATE butler_plans SET status = ?, payload_json = ? WHERE plan_id = ?')
        .run('dispatching', JSON.stringify(existing.proposal), planId);
      this.updateTurnProposal(existing.turnId, existing.proposal);
      this.db.exec('COMMIT');
      return existing;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finishPlan(planId: string, turnId: string, proposal: ButlerActionProposal) {
    this.savePlan(turnId, proposal);
    this.updateTurnProposal(turnId, proposal);
  }
}

function mapConversation(row: Record<string, unknown>): StoredConversation {
  return {
    provider: String(row.provider) as ButlerProvider,
    conversationId: String(row.conversation_id),
    title: String(row.title ?? ''),
    ...(typeof row.project === 'string' && row.project ? { project: row.project } : {}),
    ...(typeof row.cwd === 'string' && row.cwd ? { cwd: row.cwd } : {}),
    ...(typeof row.wsl_path === 'string' && row.wsl_path ? { wslPath: row.wsl_path } : {}),
    status: (row.status === 'running' || row.status === 'waiting' || row.status === 'error' ? row.status : 'idle'),
    updatedAt: String(row.updated_at ?? ''),
    ...(typeof row.last_indexed_at === 'string' && row.last_indexed_at ? { lastIndexedAt: row.last_indexed_at } : {}),
    ...(typeof row.last_signature === 'string' && row.last_signature ? { lastSignature: row.last_signature } : {}),
    ...(typeof row.summary === 'string' && row.summary ? { summary: row.summary } : {}),
    pendingCount: Number(row.pending_count ?? 0),
  };
}

function mapTurn(row: Record<string, unknown>): ButlerTurn {
  let citations: ButlerCitation[] | undefined;
  let proposal: ButlerActionProposal | undefined;
  if (typeof row.citations_json === 'string') {
    try { citations = JSON.parse(row.citations_json) as ButlerCitation[]; } catch { /* ignore */ }
  }
  if (typeof row.proposal_json === 'string') {
    try { proposal = JSON.parse(row.proposal_json) as ButlerActionProposal; } catch { /* ignore */ }
  }
  return {
    id: String(row.id),
    role: row.role === 'user' ? 'user' : 'assistant',
    text: String(row.text ?? ''),
    at: String(row.at ?? ''),
    ...(row.brain === 'claude' || row.brain === 'antigravity' ? { brain: row.brain as ButlerBrain } : {}),
    ...(row.effort === 'low' || row.effort === 'medium' ? { effort: row.effort as ButlerClaudeEffort } : {}),
    ...(typeof row.route_reason === 'string' && row.route_reason ? { routeReason: row.route_reason } : {}),
    ...(typeof row.mood === 'string' && row.mood ? { mood: row.mood as ButlerMood } : {}),
    ...(citations?.length ? { citations } : {}),
    ...(proposal ? { proposal } : {}),
  };
}
