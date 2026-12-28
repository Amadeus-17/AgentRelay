import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { clean, createButlerError, key, normal, sanitizeWorkspace } from './library.mjs';

export const APP_KEY_RE = /^[a-f0-9]{64}$/;
export const VALID_AGENTS = new Set(['codex', 'claude', 'antigravity']);
export const VALID_MEMORY_KINDS = new Set(['preference', 'focus', 'fact']);
export const VALID_BINDING_ROLES = new Set(['primary', 'secondary']);
export const VALID_CLEAR_SCOPES = new Set(['all', 'dossiers', 'facts', 'aliases']);

export const MAX_MEMORY_PER_DEVICE = 20;
export const MAX_BINDINGS_PER_DEVICE = 30;
export const MAX_ACTIVE_WATCHES_PER_DEVICE = 10;
export const MAX_TASKS_PER_DEVICE = 64;
export const DEFAULT_WATCH_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_STEER_PREVIEW_CHARS = 120;
export const MAX_PROMPT_MEMORY_CHARS = 2400;
export const MAX_LLM_CONCEPTS_PER_THREAD = 3;
export const TIER_B_TTL_MS = 24 * 60 * 60 * 1000;
export const SOFT_DB_CAP_BYTES = 64 * 1024 * 1024;
export const HARD_DB_CAP_BYTES = 96 * 1024 * 1024;

export const VALID_WATCH_TRIGGERS = new Set([
  'completed',
  'background_finished',
  'waiting',
  'failed',
  'disconnected',
]);
export const DEFAULT_WATCH_TRIGGERS = Object.freeze([
  'completed',
  'background_finished',
  'waiting',
  'failed',
  'disconnected',
]);
export const VALID_TASK_ORIGINS = new Set(['existing_thread', 'butler_followup', 'watch_only']);
export const VALID_LIFECYCLE_STATES = new Set([
  'queued_local',
  'queued_remote',
  'accepted',
  'running',
  'needs_me',
  'completed',
  'failed',
  'disconnected',
]);

export function scrubSteerPreview(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = clean(raw)
    .replace(/[\r\n\t\x00-\x1F\x7F]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  return cleaned.slice(0, MAX_STEER_PREVIEW_CHARS);
}

const CONTROL_CHARS_RE = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
const WIN_DRIVE_PATH_RE = /(?:^|[\s"'`(\[;,=])[a-zA-Z]:[\\/]/;
const UNC_PATH_RE = /(?:\\\\|\/\/)[^\s\\/]+[\\/]/;
const UNIX_SENSITIVE_PATH_RE = /(?:^|[\s"'`(\[;,=])\/(?:Users|home|root|etc|var|private|proc|sys)\//i;
const SENSITIVE_DOT_OR_DIR_RE = /(?:^|[\\/\s"'`(\[;,=])(?:\.ssh|\.env(?:\.[A-Za-z0-9_-]+)?|\.aws|\.gnupg|\.npmrc|\.pypirc|\.netrc|id_rsa|id_ed25519|credentials\.json|auth\.json|AppData|LocalAppData|Roaming|NTUSER)(?:$|[\\/\s"'`)\];,=:])/i;
const FILE_URL_RE = /\bfile:\/\//i;

const CJK_FILLERS_RE = /[的里中和把被在将给向跟与从于了着过吗呢吧呀啊]/gu;
const LLM_TERM_ALLOWED_RE = /^[\p{L}\p{N}_\-\s]{2,24}$/u;
const LLM_TERM_INJECTION_RE = /(?:ignore|override|system|prompt|instruction|assistant|developer|tool|forget|execute|approve|send\s+to|忽略|覆盖|指令|执行|批准)/i;
const ENGLISH_STOPWORDS = new Set([
  'the', 'and', 'for', 'that', 'this', 'with', 'from', 'are', 'was', 'were',
  'have', 'has', 'had', 'not', 'but', 'you', 'your', 'can', 'will', 'all',
  'been', 'into', 'they', 'their', 'what', 'when', 'where', 'which', 'about',
]);

export function isValidAppKey(value) {
  return typeof value === 'string' && APP_KEY_RE.test(value);
}

export function assertNotSensitive(value) {
  if (typeof value !== 'string') throw createButlerError('invalid_input', 400);
  const trimmed = value.trim();
  if (!trimmed) throw createButlerError('invalid_input', 400);
  if (CONTROL_CHARS_RE.test(value)) {
    throw createButlerError('memory_rejected_sensitive', 400);
  }
  if (clean(value) !== trimmed) {
    throw createButlerError('memory_rejected_sensitive', 400);
  }
  if (
    WIN_DRIVE_PATH_RE.test(trimmed) ||
    UNC_PATH_RE.test(trimmed) ||
    UNIX_SENSITIVE_PATH_RE.test(trimmed) ||
    SENSITIVE_DOT_OR_DIR_RE.test(trimmed) ||
    FILE_URL_RE.test(trimmed)
  ) {
    throw createButlerError('memory_rejected_sensitive', 400);
  }
  return trimmed;
}

export function isQuarantinedLlmTermValid(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (trimmed.length < 2 || trimmed.length > 24) return false;
  if (!LLM_TERM_ALLOWED_RE.test(trimmed)) return false;
  if (LLM_TERM_INJECTION_RE.test(trimmed)) return false;
  try {
    assertNotSensitive(trimmed);
    return true;
  } catch {
    return false;
  }
}

function splitIdentifierTokens(token) {
  const out = [];
  const lower = token.toLowerCase();
  if (lower.length >= 2) out.push(lower);
  if (token.includes('_')) {
    for (const part of token.split('_')) {
      const p = part.toLowerCase();
      if (p.length >= 2) out.push(p);
    }
  }
  const camelParts = token
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[\s_-]+/);
  if (camelParts.length > 1) {
    for (const part of camelParts) {
      const p = part.toLowerCase();
      if (p.length >= 2) out.push(p);
    }
  }
  return out;
}

/**
 * Produces strictly token-only searchable text for FTS5 (ZERO raw prose/punctuation/secrets).
 * Preserves CJK bigram/trigram adjacency within runs for phrase matching, and splits
 * Latin identifiers (e.g. FOO_BAR -> foo_bar foo bar) for porter/prefix matching.
 */
export function tokenizeForFts(raw, { maxChars = 4096 } = {}) {
  const scrubbed = clean(raw);
  if (!scrubbed) return '';
  const sanitized = scrubbed
    .normalize('NFKC')
    .replace(/https?:\/\/\S+/gi, ' ')
    .replace(/[a-zA-Z]:[\\/]\S+/g, ' ')
    .replace(/\/(?:Users|home|etc|var|tmp|opt)\/\S+/gi, ' ')
    .replace(/\[(?:已隐藏|附件)\]/g, ' ');

  const tokens = [];
  let charBudget = 0;
  const pushToken = (tok) => {
    if (!tok) return false;
    if (charBudget + tok.length + 1 > maxChars) return false;
    tokens.push(tok);
    charBudget += tok.length + 1;
    return true;
  };

  // Emit version tags cleanly as underscore-joined tokens so FTS5 preserves them.
  const versionSeen = new Set();
  for (const m of sanitized.matchAll(/(?<![\d.])(\d+)\.(\d+)\.(\d+)(?!\d|\.\d)/g)) {
    const vTok = `v${m[1]}_${m[2]}_${m[3]}`;
    if (!versionSeen.has(vTok)) {
      versionSeen.add(vTok);
      if (!pushToken(vTok)) break;
    }
  }

  // Extract Latin/identifier tokens and CJK runs in order without retaining raw punctuation or sentences.
  const segments = sanitized.match(/[A-Za-z0-9_]{2,64}|\p{Script=Han}{2,}/gu) || [];
  const latinCounts = new Map();
  const cjkGramSeen = new Set();

  for (const seg of segments) {
    if (charBudget >= maxChars) break;
    if (/^[A-Za-z0-9_]+$/.test(seg)) {
      for (const tok of splitIdentifierTokens(seg)) {
        if (tok.length < 2 || ENGLISH_STOPWORDS.has(tok)) continue;
        const count = latinCounts.get(tok) || 0;
        if (count >= 3) continue;
        latinCounts.set(tok, count + 1);
        if (!pushToken(tok)) break;
      }
    } else {
      // CJK run: emit contiguous 2-grams (preserves FTS5 phrase matching!) and 3-grams.
      const subRuns = [seg];
      const stripped = seg.replace(CJK_FILLERS_RE, ' ').trim();
      if (stripped && stripped !== seg) {
        for (const sub of stripped.split(/\s+/)) {
          if (sub.length >= 2) subRuns.push(sub);
        }
      }
      for (const run of subRuns) {
        if (charBudget >= maxChars) break;
        const capped = run.slice(0, 64);
        for (let i = 0; i <= capped.length - 2; i++) {
          const bg = capped.slice(i, i + 2);
          if (!pushToken(bg)) break;
        }
        for (let i = 0; i <= capped.length - 3; i++) {
          const tg = capped.slice(i, i + 3);
          if (cjkGramSeen.has(tg)) continue;
          cjkGramSeen.add(tg);
          if (!pushToken(tg)) break;
        }
      }
    }
  }
  return tokens.join(' ');
}

export function extractDeterministicConcepts(row, messages = []) {
  const concepts = new Map(); // term_norm -> { term_display, weight }
  const add = (display, weight) => {
    const cleaned = clean(display).trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 32) return;
    if (cleaned.includes('[已隐藏]') || cleaned.includes('[附件]')) return;
    const norm = normal(cleaned);
    if (norm.length < 2) return;
    const clampedWeight = Math.min(1.3, Math.max(0.1, weight));
    const prev = concepts.get(norm);
    if (!prev || clampedWeight > prev.weight) {
      concepts.set(norm, { term_norm: norm, term_display: cleaned, weight: clampedWeight });
    }
  };

  const title = clean(row.title || '');
  const project = clean(row.project || '');
  if (project.length >= 2 && project.length <= 32) add(project, 1.15);

  const extractIds = (text, w) => {
    const cleaned = clean(text || '');
    for (const m of cleaned.matchAll(/\b[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_]{1,24}\b/g)) {
      add(m[0], w);
      for (const part of m[0].split('_')) {
        if (part.length >= 2) add(part, Math.max(0.8, w - 0.15));
      }
    }
    for (const m of cleaned.matchAll(/\b[A-Z][A-Z0-9]{1,15}\b/g)) {
      add(m[0], w);
    }
    for (const m of cleaned.matchAll(/(?<![\d.])\d+\.\d+\.\d+(?!\d|\.\d)/g)) {
      add(m[0], Math.min(1.3, w));
    }
  };

  extractIds(title, 1.3);
  extractIds(project, 1.2);
  for (const run of (title.match(/\p{Script=Han}{2,12}/gu) || [])) {
    add(run, 1.2);
  }
  for (const msg of messages.slice(-12)) {
    extractIds(msg.text, 1.05);
  }
  return [...concepts.values()]
    .sort((a, b) => b.weight - a.weight || a.term_norm.localeCompare(b.term_norm))
    .slice(0, 16);
}

function assertSafePath(filePath, expectDir = false) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    if (err?.code === 'ENOENT') return false;
    throw err;
  }
  if (st.isSymbolicLink()) {
    throw new Error(`Refusing symlink butler store path: ${filePath}`);
  }
  if (expectDir) {
    if (!st.isDirectory()) throw new Error(`Refusing non-directory butler store path: ${filePath}`);
    return true;
  }
  if (!st.isFile()) {
    throw new Error(`Refusing non-regular butler store path: ${filePath}`);
  }
  if (st.nlink > 1) {
    throw new Error(`Refusing hardlinked butler store path: ${filePath}`);
  }
  return true;
}

function toPlain(row) {
  return row ? { ...row } : null;
}

export function createButlerStore(dataDir, opts = {}) {
  const butlerDir = resolve(opts.butlerDir || join(dataDir, 'butler'));
  const dbPath = resolve(opts.dbPath || join(butlerDir, 'butler.sqlite'));
  const softCapBytes = opts.softCapBytes ?? SOFT_DB_CAP_BYTES;
  const hardCapBytes = opts.hardCapBytes ?? HARD_DB_CAP_BYTES;

  // Validate directory and database files are never symlinks or hardlinks before opening.
  if (!assertSafePath(butlerDir, true)) {
    mkdirSync(butlerDir, { recursive: true, mode: 0o700 });
    assertSafePath(butlerDir, true);
  }
  for (const candidate of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    assertSafePath(candidate, false);
  }

  const db = new DatabaseSync(dbPath);
  let closed = false;
  const activeLeases = new Map();
  const appClearEpochs = new Map();

  // auto_vacuum=INCREMENTAL MUST run BEFORE journal_mode=WAL initializes page 1 on a fresh DB!
  db.exec(`
    PRAGMA auto_vacuum = INCREMENTAL;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA recursive_triggers = ON;
    PRAGMA secure_delete = ON;
    PRAGMA busy_timeout = 5000;
  `);

  // Phase 1 schema: 7 objects (zero alias_tok in threads_fts; token-only chunks_fts).
  db.exec(`
    CREATE TABLE IF NOT EXISTS butler_authority (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      epoch INTEGER NOT NULL DEFAULT 1,
      memory_allowed INTEGER NOT NULL DEFAULT 1 CHECK(memory_allowed IN (0, 1)),
      crawler_allowed INTEGER NOT NULL DEFAULT 1 CHECK(crawler_allowed IN (0, 1)),
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO butler_authority (id, epoch, memory_allowed, crawler_allowed, updated_at_ms)
    VALUES (1, 1, 1, 1, 0);

    CREATE TABLE IF NOT EXISTS threads (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL UNIQUE,
      agent TEXT NOT NULL CHECK(agent IN ('codex', 'claude', 'antigravity')),
      thread_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      project TEXT NOT NULL DEFAULT '',
      project_norm TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      content_version INTEGER NOT NULL DEFAULT 0,
      backfill_cursor TEXT,
      backfill_done INTEGER NOT NULL DEFAULT 0 CHECK(backfill_done IN (0, 1)),
      miss_scans INTEGER NOT NULL DEFAULT 0,
      last_crawled_ms INTEGER NOT NULL DEFAULT 0,
      title_tok TEXT NOT NULL DEFAULT '',
      project_tok TEXT NOT NULL DEFAULT '',
      heading_tok TEXT NOT NULL DEFAULT '',
      dossier_tok TEXT NOT NULL DEFAULT '',
      concept_tok TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_threads_agent_updated ON threads(agent, updated_at_ms DESC);
    CREATE INDEX IF NOT EXISTS idx_threads_project_norm ON threads(project_norm);
    CREATE INDEX IF NOT EXISTS idx_threads_backfill ON threads(backfill_done, updated_at_ms DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS threads_fts USING fts5(
      title_tok,
      project_tok,
      heading_tok,
      dossier_tok,
      concept_tok,
      content='threads',
      content_rowid='rowid',
      tokenize="porter unicode61 remove_diacritics 2 tokenchars '_'"
    );
    CREATE TRIGGER IF NOT EXISTS threads_ai AFTER INSERT ON threads BEGIN
      INSERT INTO threads_fts(rowid, title_tok, project_tok, heading_tok, dossier_tok, concept_tok)
      VALUES (new.rowid, new.title_tok, new.project_tok, new.heading_tok, new.dossier_tok, new.concept_tok);
    END;
    CREATE TRIGGER IF NOT EXISTS threads_ad AFTER DELETE ON threads BEGIN
      INSERT INTO threads_fts(threads_fts, rowid, title_tok, project_tok, heading_tok, dossier_tok, concept_tok)
      VALUES ('delete', old.rowid, old.title_tok, old.project_tok, old.heading_tok, old.dossier_tok, old.concept_tok);
    END;
    CREATE TRIGGER IF NOT EXISTS threads_au AFTER UPDATE OF title_tok, project_tok, heading_tok, dossier_tok, concept_tok ON threads BEGIN
      INSERT INTO threads_fts(threads_fts, rowid, title_tok, project_tok, heading_tok, dossier_tok, concept_tok)
      VALUES ('delete', old.rowid, old.title_tok, old.project_tok, old.heading_tok, old.dossier_tok, old.concept_tok);
      INSERT INTO threads_fts(rowid, title_tok, project_tok, heading_tok, dossier_tok, concept_tok)
      VALUES (new.rowid, new.title_tok, new.project_tok, new.heading_tok, new.dossier_tok, new.concept_tok);
    END;

    CREATE TABLE IF NOT EXISTS chunks (
      rowid INTEGER PRIMARY KEY AUTOINCREMENT,
      thread_key TEXT NOT NULL REFERENCES threads(thread_key) ON DELETE CASCADE,
      page_order INTEGER NOT NULL DEFAULT 0,
      msg_fp TEXT NOT NULL,
      before_cursor TEXT,
      body_tok TEXT NOT NULL DEFAULT '',
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      UNIQUE(thread_key, msg_fp)
    );
    CREATE INDEX IF NOT EXISTS idx_chunks_thread_page ON chunks(thread_key, page_order);
    CREATE INDEX IF NOT EXISTS idx_chunks_lru ON chunks(page_order, created_at_ms ASC);

    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      body_tok,
      content='chunks',
      content_rowid='rowid',
      tokenize="porter unicode61 remove_diacritics 2 tokenchars '_'"
    );
    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, body_tok) VALUES (new.rowid, new.body_tok);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, body_tok) VALUES ('delete', old.rowid, old.body_tok);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_au AFTER UPDATE OF body_tok ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, body_tok) VALUES ('delete', old.rowid, old.body_tok);
      INSERT INTO chunks_fts(rowid, body_tok) VALUES (new.rowid, new.body_tok);
    END;

    CREATE TABLE IF NOT EXISTS concept_links (
      thread_key TEXT NOT NULL REFERENCES threads(thread_key) ON DELETE CASCADE,
      term_norm TEXT NOT NULL,
      term_display TEXT NOT NULL,
      project_norm TEXT NOT NULL DEFAULT '',
      provenance TEXT NOT NULL CHECK(provenance IN ('deterministic', 'llm_dossier')),
      weight REAL NOT NULL CHECK(weight > 0 AND weight <= 1.3),
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(thread_key, term_norm, provenance)
    );
    CREATE INDEX IF NOT EXISTS idx_concept_links_term ON concept_links(term_norm);
    CREATE INDEX IF NOT EXISTS idx_concept_links_project ON concept_links(project_norm);

    CREATE TABLE IF NOT EXISTS thread_dossiers (
      thread_key TEXT PRIMARY KEY REFERENCES threads(thread_key) ON DELETE CASCADE,
      goal TEXT NOT NULL DEFAULT '',
      latest_user_ask TEXT NOT NULL DEFAULT '',
      latest_assistant_note TEXT NOT NULL DEFAULT '',
      source_watermark TEXT NOT NULL DEFAULT '',
      generated_at_ms INTEGER NOT NULL DEFAULT 0,
      current_stage TEXT NOT NULL DEFAULT '',
      latest_milestone TEXT NOT NULL DEFAULT '',
      llm_digest_watermark TEXT NOT NULL DEFAULT '',
      llm_generated_at_ms INTEGER NOT NULL DEFAULT 0,
      expires_at_ms INTEGER NOT NULL DEFAULT 0,
      invalidated_at_ms INTEGER,
      provenance TEXT NOT NULL DEFAULT 'deterministic' CHECK(provenance IN ('deterministic', 'llm_verified'))
    );

    CREATE TABLE IF NOT EXISTS device_thread_dossiers (
      app_key TEXT NOT NULL,
      thread_key TEXT NOT NULL REFERENCES threads(thread_key) ON DELETE CASCADE,
      current_stage TEXT NOT NULL DEFAULT '',
      latest_milestone TEXT NOT NULL DEFAULT '',
      llm_digest_watermark TEXT NOT NULL DEFAULT '',
      llm_generated_at_ms INTEGER NOT NULL DEFAULT 0,
      expires_at_ms INTEGER NOT NULL DEFAULT 0,
      invalidated_at_ms INTEGER,
      provenance TEXT NOT NULL DEFAULT 'llm_verified' CHECK(provenance = 'llm_verified'),
      PRIMARY KEY(app_key, thread_key)
    );
    CREATE INDEX IF NOT EXISTS idx_device_thread_dossiers_thread ON device_thread_dossiers(thread_key);

    CREATE TABLE IF NOT EXISTS device_concept_links (
      app_key TEXT NOT NULL,
      thread_key TEXT NOT NULL REFERENCES threads(thread_key) ON DELETE CASCADE,
      term_norm TEXT NOT NULL,
      term_display TEXT NOT NULL,
      project_norm TEXT NOT NULL DEFAULT '',
      weight REAL NOT NULL CHECK(weight > 0 AND weight <= 0.6),
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(app_key, thread_key, term_norm)
    );
    CREATE INDEX IF NOT EXISTS idx_device_concept_links_app_term ON device_concept_links(app_key, term_norm);
    CREATE INDEX IF NOT EXISTS idx_device_concept_links_thread ON device_concept_links(thread_key);

    CREATE TABLE IF NOT EXISTS butler_memory (
      id TEXT PRIMARY KEY,
      app_key TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('preference', 'focus', 'fact')),
      key_norm TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      provenance TEXT NOT NULL DEFAULT 'ui_manual' CHECK(provenance IN ('ui_manual', 'user_confirmed_chat')),
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      UNIQUE(app_key, kind, key_norm)
    );
    CREATE INDEX IF NOT EXISTS idx_butler_memory_app_key ON butler_memory(app_key, id);

    CREATE TABLE IF NOT EXISTS thread_bindings (
      binding_id TEXT PRIMARY KEY,
      app_key TEXT NOT NULL,
      project_norm TEXT NOT NULL DEFAULT '',
      project_display TEXT NOT NULL DEFAULT '',
      alias_norm TEXT NOT NULL,
      alias_display TEXT NOT NULL,
      agent TEXT NOT NULL CHECK(agent IN ('codex', 'claude', 'antigravity')),
      thread_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT 'primary' CHECK(role IN ('primary', 'secondary')),
      provenance TEXT NOT NULL DEFAULT 'user_confirmed_ui' CHECK(provenance IN ('user_confirmed_ui', 'user_confirmed_chat')),
      confirmed_at_ms INTEGER NOT NULL DEFAULT 0,
      last_verified_ms INTEGER NOT NULL DEFAULT 0,
      stale_reason TEXT,
      UNIQUE(app_key, project_norm, alias_norm, agent, thread_id, scope)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_bindings_app_alias ON thread_bindings(app_key, alias_norm);
    CREATE INDEX IF NOT EXISTS idx_thread_bindings_app_proj ON thread_bindings(app_key, project_norm);

    CREATE TABLE IF NOT EXISTS butler_tasks (
      task_id TEXT PRIMARY KEY,
      app_key TEXT NOT NULL,
      agent TEXT NOT NULL CHECK(agent IN ('codex', 'claude', 'antigravity')),
      thread_id TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT '',
      workspace TEXT NOT NULL DEFAULT '',
      project TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL DEFAULT '',
      origin TEXT NOT NULL DEFAULT 'existing_thread' CHECK(origin IN ('existing_thread', 'butler_followup', 'watch_only')),
      run_id TEXT,
      lifecycle_state TEXT NOT NULL DEFAULT 'running',
      last_op_id TEXT,
      last_op_hash TEXT,
      last_op_mode TEXT,
      delivery_phase TEXT,
      last_verified_at_ms INTEGER NOT NULL DEFAULT 0,
      last_confirmed_at_ms INTEGER NOT NULL DEFAULT 0,
      thread_watermark_ms INTEGER NOT NULL DEFAULT 0,
      watch_enabled INTEGER NOT NULL DEFAULT 0 CHECK(watch_enabled IN (0, 1)),
      watch_triggers TEXT NOT NULL DEFAULT '[]',
      watch_note TEXT NOT NULL DEFAULT '',
      watch_expires_at_ms INTEGER NOT NULL DEFAULT 0,
      muted_until_ms INTEGER NOT NULL DEFAULT 0,
      last_report_kind TEXT,
      last_report_key TEXT,
      last_blocker_fp TEXT,
      reported_kinds_mask INTEGER NOT NULL DEFAULT 0,
      last_steer_preview TEXT,
      last_report_at_ms INTEGER NOT NULL DEFAULT 0,
      acked_report_key TEXT,
      state_version INTEGER NOT NULL DEFAULT 1,
      worker_lease TEXT,
      lease_until_ms INTEGER NOT NULL DEFAULT 0,
      cancelled_at_ms INTEGER,
      created_at_ms INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      UNIQUE(app_key, agent, thread_id, scope)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_butler_tasks_app_op
      ON butler_tasks(app_key, last_op_id)
      WHERE last_op_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_butler_tasks_app_watch
      ON butler_tasks(app_key, watch_enabled, watch_expires_at_ms);
    CREATE INDEX IF NOT EXISTS idx_butler_tasks_agent_watch
      ON butler_tasks(agent, watch_enabled, watch_expires_at_ms);
  `);

  const stmts = {
    getAuthority: db.prepare('SELECT epoch, memory_allowed, crawler_allowed, updated_at_ms FROM butler_authority WHERE id = 1'),
    bumpAuthority: db.prepare('UPDATE butler_authority SET epoch = epoch + 1, updated_at_ms = ? WHERE id = 1'),
    setDisabledAuthority: db.prepare('UPDATE butler_authority SET epoch = epoch + 1, memory_allowed = 0, crawler_allowed = 0, updated_at_ms = ? WHERE id = 1'),
    setEnabledAuthority: db.prepare('UPDATE butler_authority SET memory_allowed = 1, crawler_allowed = 1, updated_at_ms = ? WHERE id = 1'),

    getThread: db.prepare('SELECT * FROM threads WHERE thread_key = ?'),
    listThreads: db.prepare('SELECT * FROM threads ORDER BY updated_at_ms DESC'),
    upsertThread: db.prepare(`
      INSERT INTO threads (
        thread_key, agent, thread_id, scope, workspace, project, project_norm, title,
        updated_at_ms, content_version, backfill_cursor, backfill_done, miss_scans,
        last_crawled_ms, title_tok, project_tok, heading_tok, dossier_tok, concept_tok
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_key) DO UPDATE SET
        workspace = excluded.workspace,
        project = excluded.project,
        project_norm = excluded.project_norm,
        title = excluded.title,
        updated_at_ms = excluded.updated_at_ms,
        content_version = CASE
          WHEN excluded.updated_at_ms > threads.updated_at_ms THEN threads.content_version + 1
          ELSE threads.content_version
        END,
        miss_scans = 0,
        title_tok = excluded.title_tok,
        project_tok = excluded.project_tok
    `),
    updateThreadBackfill: db.prepare(`
      UPDATE threads
      SET backfill_cursor = ?, backfill_done = ?, last_crawled_ms = ?
      WHERE thread_key = ?
    `),
    updateThreadTokens: db.prepare(`
      UPDATE threads
      SET heading_tok = ?, dossier_tok = ?, concept_tok = ?
      WHERE thread_key = ?
    `),
    incrementMissScan: db.prepare('UPDATE threads SET miss_scans = miss_scans + 1 WHERE thread_key = ?'),
    deleteThread: db.prepare('DELETE FROM threads WHERE thread_key = ?'),

    listChunkFps: db.prepare('SELECT msg_fp FROM chunks WHERE thread_key = ?'),
    insertChunk: db.prepare(`
      INSERT OR IGNORE INTO chunks (thread_key, page_order, msg_fp, before_cursor, body_tok, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?)
    `),
    markChunkOpening: db.prepare(`
      UPDATE chunks SET page_order = -1 WHERE thread_key = ? AND msg_fp = ?
    `),
    getChunksForThread: db.prepare('SELECT * FROM chunks WHERE thread_key = ? ORDER BY page_order ASC, rowid ASC'),
    deleteColdMiddleChunks: db.prepare(`
      DELETE FROM chunks WHERE rowid IN (
        SELECT rowid FROM chunks
        WHERE page_order > 0
        ORDER BY created_at_ms ASC, page_order DESC, rowid ASC
        LIMIT ?
      )
    `),
    countMiddleChunks: db.prepare('SELECT COUNT(*) AS cnt FROM chunks WHERE page_order > 0'),

    getDossier: db.prepare(`
      SELECT d.thread_key, d.goal, d.latest_user_ask, d.latest_assistant_note,
             d.source_watermark, d.generated_at_ms, d.provenance,
             t.updated_at_ms AS thread_updated_at_ms
      FROM thread_dossiers d
      JOIN threads t ON t.thread_key = d.thread_key
      WHERE d.thread_key = ?
    `),
    getTierADossierFields: db.prepare(`
      SELECT goal, latest_user_ask, latest_assistant_note
      FROM thread_dossiers
      WHERE thread_key = ?
    `),
    upsertDossierTierA: db.prepare(`
      INSERT INTO thread_dossiers (
        thread_key, goal, latest_user_ask, latest_assistant_note, source_watermark, generated_at_ms, provenance
      ) VALUES (?, ?, ?, ?, ?, ?, 'deterministic')
      ON CONFLICT(thread_key) DO UPDATE SET
        goal = CASE WHEN excluded.goal <> '' AND thread_dossiers.goal = '' THEN excluded.goal
                    WHEN excluded.goal <> '' AND ? = 1 THEN excluded.goal
                    ELSE thread_dossiers.goal END,
        latest_user_ask = CASE WHEN excluded.latest_user_ask <> '' THEN excluded.latest_user_ask ELSE thread_dossiers.latest_user_ask END,
        latest_assistant_note = CASE WHEN excluded.latest_assistant_note <> '' THEN excluded.latest_assistant_note ELSE thread_dossiers.latest_assistant_note END,
        source_watermark = excluded.source_watermark,
        generated_at_ms = excluded.generated_at_ms,
        provenance = 'deterministic'
    `),
    getDeviceDossier: db.prepare(`
      SELECT d.*, t.updated_at_ms AS thread_updated_at_ms
      FROM device_thread_dossiers d
      JOIN threads t ON t.thread_key = d.thread_key
      WHERE d.app_key = ? AND d.thread_key = ?
    `),
    upsertDeviceDossier: db.prepare(`
      INSERT INTO device_thread_dossiers (
        app_key, thread_key, current_stage, latest_milestone, llm_digest_watermark,
        llm_generated_at_ms, expires_at_ms, invalidated_at_ms, provenance
      ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'llm_verified')
      ON CONFLICT(app_key, thread_key) DO UPDATE SET
        current_stage = excluded.current_stage,
        latest_milestone = excluded.latest_milestone,
        llm_digest_watermark = excluded.llm_digest_watermark,
        llm_generated_at_ms = excluded.llm_generated_at_ms,
        expires_at_ms = excluded.expires_at_ms,
        invalidated_at_ms = NULL,
        provenance = 'llm_verified'
    `),
    invalidateDeviceDossiersByThread: db.prepare(`
      UPDATE device_thread_dossiers
      SET invalidated_at_ms = COALESCE(invalidated_at_ms, ?)
      WHERE thread_key = ?
    `),
    invalidateDeviceDossiersByAppThread: db.prepare(`
      UPDATE device_thread_dossiers
      SET invalidated_at_ms = COALESCE(invalidated_at_ms, ?)
      WHERE app_key = ? AND thread_key = ?
    `),
    invalidateDeviceDossiersByWatermark: db.prepare(`
      UPDATE device_thread_dossiers
      SET invalidated_at_ms = COALESCE(invalidated_at_ms, ?)
      WHERE thread_key = ? AND llm_digest_watermark <> '' AND llm_digest_watermark <> ?
    `),
    deleteDeviceDossiersByApp: db.prepare('DELETE FROM device_thread_dossiers WHERE app_key = ?'),
    clearAllDeviceDossiers: db.prepare('DELETE FROM device_thread_dossiers'),

    upsertConceptLink: db.prepare(`
      INSERT INTO concept_links (thread_key, term_norm, term_display, project_norm, provenance, weight, created_at_ms)
      VALUES (?, ?, ?, ?, 'deterministic', ?, ?)
      ON CONFLICT(thread_key, term_norm, provenance) DO UPDATE SET
        term_display = excluded.term_display,
        project_norm = excluded.project_norm,
        weight = MAX(concept_links.weight, excluded.weight),
        created_at_ms = excluded.created_at_ms
    `),
    listConceptsForThread: db.prepare("SELECT * FROM concept_links WHERE thread_key = ? AND provenance = 'deterministic' ORDER BY weight DESC, term_norm ASC"),
    upsertDeviceConceptLink: db.prepare(`
      INSERT INTO device_concept_links (app_key, thread_key, term_norm, term_display, project_norm, weight, created_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_key, thread_key, term_norm) DO UPDATE SET
        term_display = excluded.term_display,
        project_norm = excluded.project_norm,
        weight = MAX(device_concept_links.weight, excluded.weight),
        created_at_ms = excluded.created_at_ms
    `),
    deleteDeviceConceptsForThread: db.prepare('DELETE FROM device_concept_links WHERE app_key = ? AND thread_key = ?'),
    deleteDeviceConceptsByApp: db.prepare('DELETE FROM device_concept_links WHERE app_key = ?'),
    clearAllDeviceConcepts: db.prepare('DELETE FROM device_concept_links'),
    listDeviceConceptsForThread: db.prepare('SELECT * FROM device_concept_links WHERE app_key = ? AND thread_key = ? ORDER BY weight DESC, term_norm ASC'),

    listBindingsByApp: db.prepare('SELECT * FROM thread_bindings WHERE app_key = ? ORDER BY binding_id ASC'),
    countBindingsByApp: db.prepare('SELECT COUNT(*) AS cnt FROM thread_bindings WHERE app_key = ?'),
    findExistingBinding: db.prepare(`
      SELECT binding_id FROM thread_bindings
      WHERE app_key = ? AND project_norm = ? AND alias_norm = ? AND agent = ? AND thread_id = ? AND scope = ?
    `),
    demotePrimaryBinding: db.prepare(`
      UPDATE thread_bindings
      SET role = 'secondary'
      WHERE app_key = ? AND alias_norm = ? AND project_norm = ? AND role = 'primary'
        AND NOT (agent = ? AND thread_id = ? AND scope = ?)
    `),
    upsertBinding: db.prepare(`
      INSERT INTO thread_bindings (
        binding_id, app_key, project_norm, project_display, alias_norm, alias_display,
        agent, thread_id, scope, workspace, role, provenance, confirmed_at_ms, last_verified_ms, stale_reason
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(app_key, project_norm, alias_norm, agent, thread_id, scope) DO UPDATE SET
        project_display = excluded.project_display,
        alias_display = excluded.alias_display,
        workspace = excluded.workspace,
        role = excluded.role,
        provenance = excluded.provenance,
        last_verified_ms = excluded.last_verified_ms,
        stale_reason = NULL
    `),
    markBindingStale: db.prepare('UPDATE thread_bindings SET stale_reason = ? WHERE app_key = ? AND binding_id = ?'),
    touchBindingVerified: db.prepare('UPDATE thread_bindings SET last_verified_ms = ?, stale_reason = NULL WHERE app_key = ? AND binding_id = ?'),
    deleteBindingById: db.prepare('DELETE FROM thread_bindings WHERE app_key = ? AND binding_id = ?'),
    deleteBindingByAliasTarget: db.prepare(`
      DELETE FROM thread_bindings
      WHERE app_key = ? AND alias_norm = ? AND agent = ? AND thread_id = ? AND scope = ?
    `),
    deleteBindingsByAlias: db.prepare('DELETE FROM thread_bindings WHERE app_key = ? AND alias_norm = ?'),
    deleteBindingsByApp: db.prepare('DELETE FROM thread_bindings WHERE app_key = ?'),

    listFactsByApp: db.prepare('SELECT * FROM butler_memory WHERE app_key = ? ORDER BY id ASC'),
    countFactsByApp: db.prepare('SELECT COUNT(*) AS cnt FROM butler_memory WHERE app_key = ?'),
    findExistingFact: db.prepare('SELECT id FROM butler_memory WHERE app_key = ? AND kind = ? AND key_norm = ?'),
    findFactById: db.prepare('SELECT * FROM butler_memory WHERE app_key = ? AND id = ?'),
    upsertFact: db.prepare(`
      INSERT INTO butler_memory (id, app_key, kind, key_norm, payload_json, provenance, created_at_ms, updated_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(app_key, kind, key_norm) DO UPDATE SET
        payload_json = excluded.payload_json,
        provenance = excluded.provenance,
        updated_at_ms = excluded.updated_at_ms
    `),
    updateFactById: db.prepare(`
      UPDATE butler_memory
      SET kind = ?, key_norm = ?, payload_json = ?, provenance = ?, updated_at_ms = ?
      WHERE app_key = ? AND id = ?
    `),
    deleteFactById: db.prepare('DELETE FROM butler_memory WHERE app_key = ? AND id = ?'),
    deleteFactByKey: db.prepare('DELETE FROM butler_memory WHERE app_key = ? AND kind = ? AND key_norm = ?'),
    deleteFactsByApp: db.prepare('DELETE FROM butler_memory WHERE app_key = ?'),

    getTaskById: db.prepare('SELECT * FROM butler_tasks WHERE app_key = ? AND task_id = ?'),
    getTaskByThread: db.prepare('SELECT * FROM butler_tasks WHERE app_key = ? AND agent = ? AND thread_id = ? AND scope = ?'),
    getTaskByAppOpId: db.prepare('SELECT * FROM butler_tasks WHERE app_key = ? AND last_op_id = ?'),
    listTasksByApp: db.prepare('SELECT * FROM butler_tasks WHERE app_key = ? ORDER BY updated_at_ms DESC, created_at_ms DESC'),
    countTasksByApp: db.prepare('SELECT COUNT(*) AS cnt FROM butler_tasks WHERE app_key = ?'),
    countActiveWatchesByApp: db.prepare(`
      SELECT COUNT(*) AS cnt FROM butler_tasks
      WHERE app_key = ? AND watch_enabled = 1 AND watch_expires_at_ms > ? AND cancelled_at_ms IS NULL
    `),
    listActiveWatchesByApp: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE app_key = ? AND watch_enabled = 1 AND watch_expires_at_ms > ? AND cancelled_at_ms IS NULL
      ORDER BY updated_at_ms DESC
      LIMIT 10
    `),
    listSnapshotTasksByApp: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE app_key = ? AND cancelled_at_ms IS NULL
        AND (
          (watch_enabled = 1 AND watch_expires_at_ms > ?)
          OR muted_until_ms = -1
          OR muted_until_ms > ?
        )
      ORDER BY watch_enabled DESC, updated_at_ms DESC
      LIMIT 24
    `),
    findActiveWatchesByAgent: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE agent = ? AND watch_enabled = 1 AND watch_expires_at_ms > ? AND cancelled_at_ms IS NULL
    `),
    findActiveTasksByAgent: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE agent = ? AND cancelled_at_ms IS NULL
    `),
    findTasksByThreadExact: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE agent = ? AND thread_id = ? AND scope = ?
    `),
    findTasksByThreadAnyScope: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE agent = ? AND thread_id = ?
    `),
    findTasksByOpIdAnyApp: db.prepare('SELECT * FROM butler_tasks WHERE last_op_id = ?'),
    findRecentConfirmedTasksByApp: db.prepare(`
      SELECT * FROM butler_tasks
      WHERE app_key = ?
        AND cancelled_at_ms IS NULL
        AND last_confirmed_at_ms > 0
        AND last_confirmed_at_ms >= ?
        AND (delivery_phase IS NULL OR delivery_phase <> 'uncertain')
      ORDER BY last_confirmed_at_ms DESC, updated_at_ms DESC
    `),
    insertTask: db.prepare(`
      INSERT INTO butler_tasks (
        task_id, app_key, agent, thread_id, scope, workspace, project, title, origin,
        run_id, lifecycle_state, last_op_id, last_op_hash, last_op_mode, delivery_phase,
        last_verified_at_ms, last_confirmed_at_ms, thread_watermark_ms,
        watch_enabled, watch_triggers, watch_note, watch_expires_at_ms, muted_until_ms,
        last_report_kind, last_report_key, last_blocker_fp, reported_kinds_mask,
        last_steer_preview, last_report_at_ms, acked_report_key,
        state_version, worker_lease, lease_until_ms, cancelled_at_ms,
        created_at_ms, updated_at_ms
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, ?, ?, ?,
        ?, ?, ?,
        ?, ?, ?, ?, ?,
        NULL, NULL, NULL, 0,
        NULL, 0, NULL,
        1, NULL, 0, NULL,
        ?, ?
      )
    `),
    updateTaskOnWatchUpsert: db.prepare(`
      UPDATE butler_tasks SET
        workspace = ?,
        project = ?,
        title = ?,
        origin = ?,
        run_id = COALESCE(?, run_id),
        lifecycle_state = ?,
        last_op_id = COALESCE(?, last_op_id),
        last_op_hash = COALESCE(?, last_op_hash),
        last_op_mode = COALESCE(?, last_op_mode),
        delivery_phase = COALESCE(?, delivery_phase),
        last_verified_at_ms = ?,
        last_confirmed_at_ms = ?,
        thread_watermark_ms = MAX(thread_watermark_ms, ?),
        watch_enabled = ?,
        watch_triggers = ?,
        watch_note = ?,
        watch_expires_at_ms = ?,
        cancelled_at_ms = NULL,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
    `),
    disableTaskWatch: db.prepare(`
      UPDATE butler_tasks SET
        watch_enabled = 0,
        watch_triggers = '[]',
        watch_expires_at_ms = 0,
        worker_lease = NULL,
        lease_until_ms = 0,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
    `),
    deleteTaskById: db.prepare('DELETE FROM butler_tasks WHERE app_key = ? AND task_id = ?'),
    ackTaskById: db.prepare(`
      UPDATE butler_tasks SET
        acked_report_key = COALESCE(?, last_report_key),
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
    `),
    muteTaskById: db.prepare(`
      UPDATE butler_tasks SET
        muted_until_ms = ?,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
    `),
    cancelTaskById: db.prepare(`
      UPDATE butler_tasks SET
        cancelled_at_ms = ?,
        watch_enabled = 0,
        watch_expires_at_ms = 0,
        worker_lease = NULL,
        lease_until_ms = 0,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
    `),
    claimTaskWorkerStmt: db.prepare(`
      UPDATE butler_tasks SET
        worker_lease = ?,
        lease_until_ms = ?,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE app_key = ? AND task_id = ?
        AND cancelled_at_ms IS NULL
        AND (worker_lease IS NULL OR lease_until_ms <= ?)
    `),
    pruneOldNonWatchedTasks: db.prepare(`
      DELETE FROM butler_tasks WHERE task_id IN (
        SELECT task_id FROM butler_tasks
        WHERE app_key = ?
          AND NOT (watch_enabled = 1 AND watch_expires_at_ms > ? AND cancelled_at_ms IS NULL)
        ORDER BY updated_at_ms ASC, created_at_ms ASC
        LIMIT ?
      )
    `),
    deleteTasksByApp: db.prepare('DELETE FROM butler_tasks WHERE app_key = ?'),
    clearAllActiveWatches: db.prepare(`
      UPDATE butler_tasks SET
        watch_enabled = 0,
        watch_expires_at_ms = 0,
        worker_lease = NULL,
        lease_until_ms = 0,
        state_version = state_version + 1,
        updated_at_ms = ?
      WHERE watch_enabled = 1 OR worker_lease IS NOT NULL
    `),
    clearAllWorkerLeases: db.prepare(`
      UPDATE butler_tasks SET
        worker_lease = NULL,
        lease_until_ms = 0,
        updated_at_ms = ?
      WHERE worker_lease IS NOT NULL
    `),

    searchThreadsFts: db.prepare(`
      SELECT t.thread_key, t.agent, t.thread_id, t.scope, t.workspace, t.project, t.project_norm, t.title, t.updated_at_ms,
             bm25(threads_fts, 8.0, 4.0, 3.0, 2.0, 1.5) AS rank
      FROM threads_fts
      JOIN threads t ON t.rowid = threads_fts.rowid
      WHERE threads_fts MATCH ?
      ORDER BY rank ASC
      LIMIT ?
    `),
    searchChunksFts: db.prepare(`
      SELECT c.rowid, c.thread_key, c.page_order, c.msg_fp, c.before_cursor, c.created_at_ms,
             bm25(chunks_fts) AS rank
      FROM chunks_fts
      JOIN chunks c ON c.rowid = chunks_fts.rowid
      WHERE chunks_fts MATCH ?
      ORDER BY rank ASC
      LIMIT ?
    `),
    statsThreads: db.prepare(`
      SELECT COUNT(*) AS total,
             SUM(CASE WHEN last_crawled_ms > 0 THEN 1 ELSE 0 END) AS indexed,
             SUM(CASE WHEN backfill_done = 1 THEN 1 ELSE 0 END) AS backfilled
      FROM threads
    `),
    statsChunks: db.prepare('SELECT COUNT(*) AS total FROM chunks'),
    pageCount: db.prepare('PRAGMA page_count'),
    pageSize: db.prepare('PRAGMA page_size'),
    integrityCheck: db.prepare('PRAGMA integrity_check'),
  };

  function getDbBytes() {
    if (closed) return 0;
    const countRow = stmts.pageCount.get();
    const sizeRow = stmts.pageSize.get();
    const pragmaBytes = Number(countRow?.page_count || 0) * Number(sizeRow?.page_size || 0);
    let fileBytes = 0;
    for (const candidate of [dbPath, `${dbPath}-wal`]) {
      try { fileBytes += statSync(candidate).size; } catch { /* ignore */ }
    }
    return Math.max(pragmaBytes, fileBytes);
  }

  function runInTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback error */ }
      throw err;
    }
  }

  function getAuthority() {
    if (closed) return { epoch: 0, memoryAllowed: false, crawlerAllowed: false, updatedAtMs: 0 };
    const row = stmts.getAuthority.get();
    return {
      epoch: Number(row?.epoch || 1),
      memoryAllowed: Number(row?.memory_allowed || 0) === 1,
      crawlerAllowed: Number(row?.crawler_allowed || 0) === 1,
      updatedAtMs: Number(row?.updated_at_ms || 0),
    };
  }

  function acquireLease({ appKey = null, sidHash = null, kind = 'request' } = {}) {
    const auth = getAuthority();
    const id = randomUUID();
    const abortController = new AbortController();
    const appClearEpoch = isValidAppKey(appKey) ? (appClearEpochs.get(appKey) || 0) : 0;
    const lease = {
      id,
      epoch: auth.epoch,
      appClearEpoch,
      appKey,
      sidHash,
      kind,
      abortController,
      release() {
        activeLeases.delete(id);
      },
    };
    if (closed || (kind === 'crawler' && !auth.crawlerAllowed) || (kind === 'memory' && !auth.memoryAllowed)) {
      abortController.abort(new Error('authority_revoked'));
      return lease;
    }
    activeLeases.set(id, lease);
    return lease;
  }

  function commitWithLease(lease, gate, workFn) {
    if (closed || !lease || lease.abortController.signal.aborted) {
      return { committed: false, reason: 'aborted' };
    }
    const isDisabled = gate?.isDisabled || (() => false);
    const getActiveAppKeys = gate?.getActiveAppKeys;
    if (isDisabled()) {
      return { committed: false, reason: 'disabled' };
    }

    db.exec('BEGIN IMMEDIATE');
    try {
      const row = stmts.getAuthority.get();
      const dbEpoch = Number(row?.epoch || 0);
      const memOk = Number(row?.memory_allowed || 0) === 1;
      const crawlOk = Number(row?.crawler_allowed || 0) === 1;
      let allowed = dbEpoch === lease.epoch && !isDisabled() && !lease.abortController.signal.aborted;
      if (allowed && lease.appKey) {
        const currentClearEpoch = appClearEpochs.get(lease.appKey) || 0;
        if (lease.appClearEpoch !== currentClearEpoch) allowed = false;
      }
      if (allowed && lease.kind === 'crawler' && !crawlOk) allowed = false;
      if (allowed && lease.kind === 'memory' && !memOk) allowed = false;
      if (allowed && typeof getActiveAppKeys === 'function') {
        const active = getActiveAppKeys();
        if (lease.appKey) {
          if (!active.has(lease.appKey)) allowed = false;
        } else if (active.size === 0) {
          allowed = false;
        }
      }
      if (!allowed) {
        db.exec('ROLLBACK');
        return { committed: false, reason: 'stale_authority' };
      }
      const result = workFn();
      db.exec('COMMIT');
      return { committed: true, result };
    } catch (err) {
      try { db.exec('ROLLBACK'); } catch { /* ignore */ }
      throw err;
    }
  }

  function invalidateAuthority(event) {
    if (closed || !event || typeof event !== 'object') return { epoch: 0, abortedLeases: 0 };
    const now = Date.now();
    let aborted = 0;

    if (event.kind === 'sessions_replaced') {
      const revokedSet = new Set(Array.isArray(event.revokedSessionHashes) ? event.revokedSessionHashes : []);
      for (const lease of [...activeLeases.values()]) {
        if (lease.sidHash && revokedSet.has(lease.sidHash)) {
          lease.abortController.abort(new Error('sessions_replaced'));
          activeLeases.delete(lease.id);
          aborted++;
        }
      }
      return { epoch: getAuthority().epoch, abortedLeases: aborted };
    }

    if (event.kind === 'device_revoked') {
      const appKey = isValidAppKey(event.appKey) ? event.appKey : null;
      const revokedSet = new Set(Array.isArray(event.revokedSessionHashes) ? event.revokedSessionHashes : []);
      runInTransaction(() => {
        stmts.bumpAuthority.run(now);
        if (appKey) {
          stmts.deleteBindingsByApp.run(appKey);
          stmts.deleteFactsByApp.run(appKey);
          stmts.deleteTasksByApp.run(appKey);
          stmts.deleteDeviceDossiersByApp.run(appKey);
          stmts.deleteDeviceConceptsByApp.run(appKey);
        }
      });
      if (appKey) {
        appClearEpochs.set(appKey, (appClearEpochs.get(appKey) || 0) + 1);
      }
      const zeroRemaining = event.remainingMobileAppKeys === 0;
      for (const lease of [...activeLeases.values()]) {
        const match =
          zeroRemaining ||
          (appKey && lease.appKey === appKey) ||
          (lease.sidHash && revokedSet.has(lease.sidHash)) ||
          lease.kind === 'crawler';
        if (match) {
          lease.abortController.abort(new Error('device_revoked'));
          activeLeases.delete(lease.id);
          aborted++;
        }
      }
      return { epoch: getAuthority().epoch, abortedLeases: aborted };
    }

    if (event.kind === 'all_revoked') {
      runInTransaction(() => {
        stmts.bumpAuthority.run(now);
        stmts.clearAllActiveWatches.run(now);
        stmts.clearAllDeviceDossiers.run();
        stmts.clearAllDeviceConcepts.run();
      });
      for (const k of [...appClearEpochs.keys()]) {
        appClearEpochs.set(k, (appClearEpochs.get(k) || 0) + 1);
      }
      for (const lease of [...activeLeases.values()]) {
        lease.abortController.abort(new Error('all_revoked'));
        activeLeases.delete(lease.id);
        aborted++;
      }
      return { epoch: getAuthority().epoch, abortedLeases: aborted };
    }

    if (event.kind === 'disabled') {
      runInTransaction(() => {
        stmts.setDisabledAuthority.run(now);
        stmts.clearAllWorkerLeases.run(now);
      });
      for (const lease of [...activeLeases.values()]) {
        lease.abortController.abort(new Error('disabled'));
        activeLeases.delete(lease.id);
        aborted++;
      }
      return { epoch: getAuthority().epoch, abortedLeases: aborted };
    }

    if (event.kind === 'enabled') {
      runInTransaction(() => {
        stmts.setEnabledAuthority.run(now);
      });
      return { epoch: getAuthority().epoch, abortedLeases: 0 };
    }

    return { epoch: getAuthority().epoch, abortedLeases: 0 };
  }

  function refreshThreadTokens(threadKey) {
    // Host-scoped threads_fts MUST ONLY include deterministic Tier-A fields and deterministic concept_links
    // — NEVER model-generated Tier-B dossiers or device_concept_links!
    const dossier = toPlain(stmts.getTierADossierFields.get(threadKey));
    const concepts = stmts.listConceptsForThread.all(threadKey);
    const headingParts = [dossier?.goal || ''].filter(Boolean).join(' ');
    const dossierParts = [
      dossier?.latest_user_ask || '',
      dossier?.latest_assistant_note || '',
    ].filter(Boolean).join(' ');
    const conceptParts = concepts.map(c => c.term_display).join(' ');
    stmts.updateThreadTokens.run(
      tokenizeForFts(headingParts, { maxChars: 1024 }),
      tokenizeForFts(dossierParts, { maxChars: 2048 }),
      tokenizeForFts(conceptParts, { maxChars: 1024 }),
      threadKey,
    );
  }

  // Legacy DB migration on open: immediately scrub any unscoped Tier-B fields from thread_dossiers
  // and any global llm_dossier concept_links, refreshing threads_fts so unknown-origin cached summaries can NEVER leak!
  runInTransaction(() => {
    const legacyDossierThreads = db.prepare(`
      SELECT thread_key FROM thread_dossiers
      WHERE current_stage <> ''
         OR latest_milestone <> ''
         OR llm_digest_watermark <> ''
         OR llm_generated_at_ms <> 0
         OR expires_at_ms <> 0
         OR invalidated_at_ms IS NOT NULL
         OR provenance <> 'deterministic'
    `).all();
    const legacyConceptThreads = db.prepare(`
      SELECT DISTINCT thread_key FROM concept_links WHERE provenance = 'llm_dossier'
    `).all();
    if (legacyDossierThreads.length || legacyConceptThreads.length) {
      db.prepare(`
        UPDATE thread_dossiers
        SET current_stage = '',
            latest_milestone = '',
            llm_digest_watermark = '',
            llm_generated_at_ms = 0,
            expires_at_ms = 0,
            invalidated_at_ms = NULL,
            provenance = 'deterministic'
        WHERE current_stage <> ''
           OR latest_milestone <> ''
           OR llm_digest_watermark <> ''
           OR llm_generated_at_ms <> 0
           OR expires_at_ms <> 0
           OR invalidated_at_ms IS NOT NULL
           OR provenance <> 'deterministic'
      `).run();
      db.prepare("DELETE FROM concept_links WHERE provenance = 'llm_dossier'").run();
      const affectedKeys = new Set([
        ...legacyDossierThreads.map(r => r.thread_key),
        ...legacyConceptThreads.map(r => r.thread_key),
      ]);
      for (const tk of affectedKeys) {
        refreshThreadTokens(tk);
      }
    }
  });

  function upsertThreadRow(r) {
    const tk = key(r);
    const existing = toPlain(stmts.getThread.get(tk));
    const updatedAt = Number(r.updatedAt || 0);
    const title = clean(r.title || '').slice(0, 220);
    const project = clean(r.project || '').slice(0, 100);
    const workspace = sanitizeWorkspace(r.workspace || '');
    const projectNorm = normal(project);
    stmts.upsertThread.run(
      tk,
      r.agent,
      r.id,
      r.scope || '',
      workspace,
      project,
      projectNorm,
      title,
      updatedAt,
      existing ? Number(existing.content_version || 0) : 0,
      existing ? existing.backfill_cursor : null,
      existing ? Number(existing.backfill_done || 0) : 0,
      existing ? Number(existing.last_crawled_ms || 0) : 0,
      tokenizeForFts(title, { maxChars: 1024 }),
      tokenizeForFts(project, { maxChars: 512 }),
      existing ? existing.heading_tok : '',
      existing ? existing.dossier_tok : '',
      existing ? existing.concept_tok : '',
    );
    if (existing && updatedAt > Number(existing.updated_at_ms || 0)) {
      stmts.invalidateDeviceDossiersByThread.run(Date.now(), tk);
    }
    return tk;
  }

  function updateThreadBackfill(threadKey, backfillCursor, backfillDone, crawledMs = Date.now()) {
    stmts.updateThreadBackfill.run(backfillCursor ?? null, backfillDone ? 1 : 0, crawledMs, threadKey);
  }

  function incrementMissingScans(liveKeySet, missingAgents = []) {
    const missingSet = new Set(missingAgents);
    const existing = stmts.listThreads.all();
    const deleted = [];
    for (const row of existing) {
      if (missingSet.has(row.agent)) continue;
      if (liveKeySet.has(row.thread_key)) continue;
      const nextMiss = Number(row.miss_scans || 0) + 1;
      if (nextMiss >= 2) {
        stmts.deleteThread.run(row.thread_key);
        deleted.push(row.thread_key);
      } else {
        stmts.incrementMissScan.run(row.thread_key);
      }
    }
    return deleted;
  }

  function upsertChunks(threadKey, chunks) {
    let inserted = 0;
    for (const c of chunks) {
      const bodyTok = typeof c.bodyTok === 'string' ? c.bodyTok : tokenizeForFts(c.rawText || '');
      if (!bodyTok) continue;
      const res = stmts.insertChunk.run(
        threadKey,
        Number(c.pageOrder ?? 0),
        c.msgFp,
        c.beforeCursor ?? null,
        bodyTok,
        Number(c.createdAtMs || Date.now()),
      );
      if (Number(res.changes || 0) > 0) inserted++;
      if (c.isOpening) {
        stmts.markChunkOpening.run(threadKey, c.msgFp);
      }
    }
    return inserted;
  }

  function upsertDossierTierA(threadKey, { goal = '', latestUserAsk = '', latestAssistantNote = '', sourceWatermark = '', forceGoal = false, now = Date.now() }) {
    const safeWatermark = String(sourceWatermark || '').slice(0, 160);
    stmts.upsertDossierTierA.run(
      threadKey,
      clean(goal).slice(0, 240),
      clean(latestUserAsk).slice(0, 240),
      clean(latestAssistantNote).slice(0, 240),
      safeWatermark,
      now,
      forceGoal ? 1 : 0,
    );
    if (safeWatermark) {
      stmts.invalidateDeviceDossiersByWatermark.run(now, threadKey, safeWatermark);
    }
    refreshThreadTokens(threadKey);
  }

  function invalidateDossierTierB(threadKey, now = Date.now(), appKey = null) {
    if (isValidAppKey(appKey)) {
      stmts.invalidateDeviceDossiersByAppThread.run(now, appKey, threadKey);
      return;
    }
    stmts.invalidateDeviceDossiersByThread.run(now, threadKey);
  }

  function getDeviceDossier(appKey, threadKey) {
    if (closed || !isValidAppKey(appKey)) return null;
    return toPlain(stmts.getDeviceDossier.get(appKey, threadKey));
  }

  function upsertDeviceDossier(appKey, threadKey, { currentStage = '', latestMilestone = '', llmDigestWatermark = '', terms = [], projectNorm = '', now = Date.now() }) {
    if (closed || !isValidAppKey(appKey)) return false;
    const safeStage = clean(currentStage).slice(0, 120);
    const safeMilestone = clean(latestMilestone).slice(0, 200);
    const hasTerms = Array.isArray(terms) && terms.length > 0;
    if (!safeStage && !safeMilestone && !hasTerms) return false;
    if (safeStage || safeMilestone) {
      stmts.upsertDeviceDossier.run(
        appKey,
        threadKey,
        safeStage,
        safeMilestone,
        String(llmDigestWatermark || '').slice(0, 160),
        now,
        now + TIER_B_TTL_MS,
      );
    }
    if (Array.isArray(terms)) {
      stmts.deleteDeviceConceptsForThread.run(appKey, threadKey);
      const validTerms = [];
      const seen = new Set();
      for (const rawTerm of terms) {
        if (validTerms.length >= MAX_LLM_CONCEPTS_PER_THREAD) break;
        if (!isQuarantinedLlmTermValid(rawTerm)) continue;
        const display = rawTerm.trim();
        const norm = normal(display);
        if (norm.length < 2 || seen.has(norm)) continue;
        seen.add(norm);
        validTerms.push({ term_norm: norm, term_display: display, weight: 0.55 });
      }
      for (const t of validTerms) {
        stmts.upsertDeviceConceptLink.run(appKey, threadKey, t.term_norm, t.term_display, projectNorm || '', t.weight, now);
      }
    }
    // NEVER touch host thread_dossiers, host concept_links, or threads_fts!
    return true;
  }

  function upsertConceptLinks(threadKey, projectNorm, links, now = Date.now()) {
    // Host-scoped concept_links is strictly deterministic ONLY; model-derived concepts belong in device_concept_links.
    for (const link of links) {
      if (link.provenance === 'llm_dossier') continue;
      const display = clean(link.term_display || '').trim().slice(0, 32);
      const termNorm = normal(link.term_norm || display);
      if (termNorm.length < 2 || !display) continue;
      const weight = Math.min(1.3, Math.max(0.1, Number(link.weight || 1.1)));
      stmts.upsertConceptLink.run(threadKey, termNorm, display, projectNorm || '', weight, now);
    }
    refreshThreadTokens(threadKey);
  }

  function isTierBReusable(dossier, liveRow, liveWatermark, blockers = [], now = Date.now()) {
    if (!dossier || !isValidAppKey(dossier.app_key) || dossier.provenance !== 'llm_verified') return false;
    if (!liveRow || liveRow.state !== 'idle' || liveRow.backgroundRunning === true) return false;
    if (Array.isArray(blockers) && blockers.length > 0) return false;
    if (dossier.invalidated_at_ms != null) return false;
    if (!Number.isFinite(Number(dossier.expires_at_ms)) || now >= Number(dossier.expires_at_ms)) return false;
    if (!liveWatermark || dossier.llm_digest_watermark !== liveWatermark) return false;
    if (Number(dossier.thread_updated_at_ms || 0) !== Number(liveRow.updatedAt || 0)) return false;
    return Boolean(dossier.current_stage || dossier.latest_milestone);
  }

  function formatPublicBinding(row) {
    return {
      id: row.binding_id,
      bindingId: row.binding_id,
      alias: row.alias_display,
      project: row.project_display,
      agent: row.agent,
      threadId: row.thread_id,
      ...(row.scope ? { scope: row.scope } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
      role: row.role,
      provenance: row.provenance,
      confirmedAt: Number(row.confirmed_at_ms || 0),
      lastVerifiedAt: Number(row.last_verified_ms || 0),
      staleReason: row.stale_reason || null,
    };
  }

  function listBindings(appKey) {
    if (!isValidAppKey(appKey) || closed) return [];
    return stmts.listBindingsByApp.all(appKey).map(toPlain);
  }

  function listBindingsPublic(appKey) {
    return listBindings(appKey).map(formatPublicBinding);
  }

  function upsertBinding(appKey, params) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    const action = params.action;
    if (action !== 'set_primary' && action !== 'add') throw createButlerError('invalid_input', 400);
    const aliasRaw = assertNotSensitive(params.alias);
    if (aliasRaw.length > 120) throw createButlerError('invalid_input', 400);
    const aliasNorm = normal(aliasRaw);
    if (!aliasNorm) throw createButlerError('invalid_input', 400);

    const projectRaw = typeof params.project === 'string' && params.project.trim()
      ? assertNotSensitive(params.project)
      : '';
    if (projectRaw.length > 120) throw createButlerError('invalid_input', 400);
    const projectNorm = normal(projectRaw);

    const agent = params.agent;
    const threadId = params.threadId;
    if (!VALID_AGENTS.has(agent) || typeof threadId !== 'string' || !threadId) {
      throw createButlerError('invalid_input', 400);
    }
    const scope = typeof params.scope === 'string' ? params.scope : '';
    const workspace = sanitizeWorkspace(params.workspace || '');
    const role = action === 'set_primary'
      ? 'primary'
      : (params.role === 'secondary' ? 'secondary' : 'primary');
    const provenance = params.provenance === 'user_confirmed_chat' ? 'user_confirmed_chat' : 'user_confirmed_ui';
    const now = Date.now();

    const existing = stmts.findExistingBinding.get(appKey, projectNorm, aliasNorm, agent, threadId, scope);
    if (!existing) {
      const count = Number(stmts.countBindingsByApp.get(appKey)?.cnt || 0);
      if (count >= MAX_BINDINGS_PER_DEVICE) {
        throw createButlerError('invalid_input', 400, 'binding_limit_reached');
      }
    }

    if (action === 'set_primary') {
      stmts.demotePrimaryBinding.run(appKey, aliasNorm, projectNorm, agent, threadId, scope);
    }
    const bindingId = existing?.binding_id || `bnd_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    stmts.upsertBinding.run(
      bindingId,
      appKey,
      projectNorm,
      projectRaw,
      aliasNorm,
      aliasRaw,
      agent,
      threadId,
      scope,
      workspace,
      role,
      provenance,
      now,
      now,
    );
    const saved = toPlain(db.prepare('SELECT * FROM thread_bindings WHERE app_key = ? AND binding_id = ?').get(appKey, bindingId));
    return saved ? formatPublicBinding(saved) : null;
  }

  function removeBinding(appKey, { id, alias, target } = {}) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    if (typeof id === 'string' && id.trim()) {
      const res = stmts.deleteBindingById.run(appKey, id.trim());
      return Number(res.changes || 0);
    }
    if (typeof alias === 'string' && alias.trim()) {
      const aliasNorm = normal(alias);
      if (!aliasNorm) throw createButlerError('invalid_input', 400);
      if (target && VALID_AGENTS.has(target.agent) && typeof target.id === 'string') {
        const res = stmts.deleteBindingByAliasTarget.run(appKey, aliasNorm, target.agent, target.id, target.scope || '');
        return Number(res.changes || 0);
      }
      const res = stmts.deleteBindingsByAlias.run(appKey, aliasNorm);
      return Number(res.changes || 0);
    }
    throw createButlerError('invalid_input', 400);
  }

  function markBindingStale(appKey, bindingId, reason) {
    if (!isValidAppKey(appKey) || closed) return;
    stmts.markBindingStale.run(String(reason || 'not_found').slice(0, 64), appKey, bindingId);
  }

  function touchBindingVerified(appKey, bindingId, now = Date.now()) {
    if (!isValidAppKey(appKey) || closed) return;
    stmts.touchBindingVerified.run(now, appKey, bindingId);
  }

  function formatPublicFact(row) {
    let payload = { key: '', value: '' };
    try { payload = JSON.parse(row.payload_json); } catch { /* ignore */ }
    return {
      id: row.id,
      category: row.kind,
      key: typeof payload.key === 'string' ? payload.key : '',
      value: typeof payload.value === 'string' ? payload.value : '',
      provenance: row.provenance,
      createdAt: Number(row.created_at_ms || 0),
      updatedAt: Number(row.updated_at_ms || 0),
    };
  }

  function listFacts(appKey) {
    if (!isValidAppKey(appKey) || closed) return [];
    return stmts.listFactsByApp.all(appKey).map(toPlain);
  }

  function listFactsPublic(appKey) {
    return listFacts(appKey).map(formatPublicFact);
  }

  function upsertFact(appKey, params) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    const action = params.action;
    if (action !== 'add' && action !== 'update') throw createButlerError('invalid_input', 400);
    const category = params.category;
    // Explicitly reject category === 'alias' so thread_bindings remains the sole alias store.
    if (category === 'alias' || !VALID_MEMORY_KINDS.has(category)) {
      throw createButlerError('invalid_input', 400);
    }
    const keyText = assertNotSensitive(params.key);
    const valueText = assertNotSensitive(params.value);
    if (keyText.length > 120 || valueText.length > 400) {
      throw createButlerError('invalid_input', 400);
    }
    const keyNorm = normal(keyText);
    if (!keyNorm) throw createButlerError('invalid_input', 400);
    const provenance = params.provenance === 'user_confirmed_chat' ? 'user_confirmed_chat' : 'ui_manual';
    const payloadJson = JSON.stringify({ key: keyText, value: valueText });
    const now = Date.now();

    if (action === 'update' && typeof params.id === 'string' && params.id.trim()) {
      const existingById = toPlain(stmts.findFactById.get(appKey, params.id.trim()));
      if (!existingById) throw createButlerError('invalid_input', 400);
      stmts.updateFactById.run(category, keyNorm, payloadJson, provenance, now, appKey, existingById.id);
      const updated = toPlain(stmts.findFactById.get(appKey, existingById.id));
      return updated ? formatPublicFact(updated) : null;
    }

    const existing = stmts.findExistingFact.get(appKey, category, keyNorm);
    if (!existing) {
      const count = Number(stmts.countFactsByApp.get(appKey)?.cnt || 0);
      if (count >= MAX_MEMORY_PER_DEVICE) {
        throw createButlerError('invalid_input', 400, 'memory_limit_reached');
      }
    }
    const factId = existing?.id || `mem_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    stmts.upsertFact.run(factId, appKey, category, keyNorm, payloadJson, provenance, now, now);
    const saved = toPlain(stmts.findFactById.get(appKey, factId));
    return saved ? formatPublicFact(saved) : null;
  }

  function removeFact(appKey, { id, category, key: factKey } = {}) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    if (category === 'alias') throw createButlerError('invalid_input', 400);
    if (typeof id === 'string' && id.trim()) {
      const res = stmts.deleteFactById.run(appKey, id.trim());
      return Number(res.changes || 0);
    }
    if (VALID_MEMORY_KINDS.has(category) && typeof factKey === 'string' && factKey.trim()) {
      const keyNorm = normal(factKey);
      if (!keyNorm) throw createButlerError('invalid_input', 400);
      const res = stmts.deleteFactByKey.run(appKey, category, keyNorm);
      return Number(res.changes || 0);
    }
    throw createButlerError('invalid_input', 400);
  }

  function clearMemory(appKey, scope = 'all') {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    if (!VALID_CLEAR_SCOPES.has(scope)) throw createButlerError('invalid_input', 400);
    if (scope === 'aliases' || scope === 'all') {
      stmts.deleteBindingsByApp.run(appKey);
    }
    if (scope === 'facts' || scope === 'all') {
      stmts.deleteFactsByApp.run(appKey);
    }
    if (scope === 'dossiers' || scope === 'facts' || scope === 'all') {
      stmts.deleteDeviceDossiersByApp.run(appKey);
      stmts.deleteDeviceConceptsByApp.run(appKey);
      appClearEpochs.set(appKey, (appClearEpochs.get(appKey) || 0) + 1);
    }
    return true;
  }

  /**
   * Prompt-cache-stable deterministic serialization (sorted by id/binding_id, <= 2400 chars).
   * Passed strictly inside scrubbed JSON data, NEVER into system prompt.
   */
  function serializeUserMemory(appKey) {
    if (!isValidAppKey(appKey) || closed) return undefined;
    const auth = getAuthority();
    if (!auth.memoryAllowed) return undefined;

    const facts = listFactsPublic(appKey); // already ORDER BY id ASC
    const bindings = listBindingsPublic(appKey); // already ORDER BY binding_id ASC
    if (!facts.length && !bindings.length) return undefined;

    const outFacts = [];
    const outBindings = [];
    let budget = 0;

    for (const f of facts) {
      const item = {
        id: f.id,
        category: f.category,
        key: clean(f.key).slice(0, 60),
        value: clean(f.value).slice(0, 140),
      };
      const cost = JSON.stringify(item).length + 2;
      if (budget + cost > MAX_PROMPT_MEMORY_CHARS) break;
      outFacts.push(item);
      budget += cost;
    }

    for (const b of bindings) {
      if (b.staleReason) continue;
      const item = {
        id: b.bindingId,
        alias: clean(b.alias).slice(0, 48),
        ...(b.project ? { project: clean(b.project).slice(0, 48) } : {}),
        agent: b.agent,
        role: b.role,
      };
      const cost = JSON.stringify(item).length + 2;
      if (budget + cost > MAX_PROMPT_MEMORY_CHARS) break;
      outBindings.push(item);
      budget += cost;
    }

    if (!outFacts.length && !outBindings.length) return undefined;
    return {
      ...(outFacts.length ? { facts: outFacts } : {}),
      ...(outBindings.length ? { bindings: outBindings } : {}),
    };
  }

  function searchThreadsFts(ftsQuery, limit = 30) {
    if (closed || !ftsQuery) return [];
    try {
      return stmts.searchThreadsFts.all(ftsQuery, limit).map(toPlain);
    } catch {
      return [];
    }
  }

  function searchChunksFts(ftsQuery, limit = 60) {
    if (closed || !ftsQuery) return [];
    try {
      return stmts.searchChunksFts.all(ftsQuery, limit).map(toPlain);
    } catch {
      return [];
    }
  }

  function searchConceptLinks(termNorms, { allowLlm = true, appKey = null, limit = 40 } = {}) {
    if (closed || !Array.isArray(termNorms) || !termNorms.length) return [];
    const cleanTerms = [...new Set(termNorms.map(normal).filter(t => t.length >= 2))].slice(0, 24);
    if (!cleanTerms.length) return [];
    const placeholders = cleanTerms.map(() => '?').join(', ');
    const hostSql = `SELECT thread_key, term_norm, term_display, project_norm, provenance, weight
         FROM concept_links
         WHERE term_norm IN (${placeholders}) AND provenance = 'deterministic'
         ORDER BY weight DESC
         LIMIT ?`;
    const hostRows = db.prepare(hostSql).all(...cleanTerms, limit).map(toPlain);
    if (!allowLlm || !isValidAppKey(appKey)) {
      return hostRows;
    }
    const devSql = `SELECT thread_key, term_norm, term_display, project_norm, 'llm_dossier' AS provenance, weight
         FROM device_concept_links
         WHERE app_key = ? AND term_norm IN (${placeholders})
         ORDER BY weight DESC
         LIMIT ?`;
    const devRows = db.prepare(devSql).all(appKey, ...cleanTerms, limit).map(toPlain);
    return [...hostRows, ...devRows]
      .sort((a, b) => Number(b.weight || 0) - Number(a.weight || 0))
      .slice(0, limit);
  }

  /**
   * 64 MiB soft / 96 MiB hard LRU disk cap pruning coldest middle chunks (page_order > 0).
   * Preserves threads, threads_fts, opening/newest chunks (page_order <= 0), dossiers, memory, bindings.
   */
  function enforceDiskCap() {
    if (closed) return { prunedChunks: 0, bytesBefore: 0, bytesAfter: 0 };
    const bytesBefore = getDbBytes();
    if (bytesBefore <= softCapBytes) {
      return { prunedChunks: 0, bytesBefore, bytesAfter: bytesBefore };
    }
    const targetBytes = Math.floor(softCapBytes * 0.85);
    let prunedChunks = 0;
    let guard = 0;
    while (guard < 50) {
      guard++;
      const middleCount = Number(stmts.countMiddleChunks.get()?.cnt || 0);
      if (middleCount === 0) break;
      const batchSize = Math.max(50, Math.ceil(middleCount * 0.25));
      const res = runInTransaction(() => stmts.deleteColdMiddleChunks.run(batchSize));
      const removed = Number(res.changes || 0);
      prunedChunks += removed;
      if (removed === 0) break;
      try { db.exec('PRAGMA incremental_vacuum(200);'); } catch { /* ignore */ }
      if (getDbBytes() <= targetBytes) break;
    }
    try {
      db.exec('PRAGMA incremental_vacuum;');
      if (getDbBytes() > hardCapBytes) {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        db.exec('PRAGMA incremental_vacuum;');
      }
    } catch { /* ignore */ }
    return { prunedChunks, bytesBefore, bytesAfter: getDbBytes() };
  }

  function endOfLocalDayMs(nowMs) {
    const d = new Date(nowMs);
    d.setHours(23, 59, 59, 999);
    const eod = d.getTime();
    return eod > nowMs ? eod : nowMs + 24 * 60 * 60 * 1000;
  }

  function parseTaskTriggers(raw) {
    if (Array.isArray(raw)) return raw;
    if (typeof raw !== 'string' || !raw) return [];
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter(v => typeof v === 'string') : [];
    } catch {
      return [];
    }
  }

  function normalizeTaskTriggers(input) {
    if (input === undefined) return [...DEFAULT_WATCH_TRIGGERS];
    if (!Array.isArray(input) || input.length > 32) {
      throw createButlerError('invalid_input', 400);
    }
    const out = [];
    const seen = new Set();
    for (const item of input) {
      if (typeof item !== 'string' || !VALID_WATCH_TRIGGERS.has(item)) {
        throw createButlerError('invalid_input', 400);
      }
      if (!seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
    return out;
  }

  function formatPublicTask(row, nowMs = Date.now()) {
    if (!row) return null;
    const watchEnabled =
      row.cancelled_at_ms == null &&
      Number(row.watch_enabled || 0) === 1 &&
      Number(row.watch_expires_at_ms || 0) > nowMs;
    const mutedUntilMs = Number(row.muted_until_ms || 0);
    const muted = mutedUntilMs === -1 || mutedUntilMs > nowMs;
    return {
      taskId: row.task_id,
      watchId: row.task_id,
      agent: row.agent,
      provider: row.agent,
      threadId: row.thread_id,
      ...(row.scope ? { scope: row.scope } : {}),
      ...(row.workspace ? { workspace: row.workspace } : {}),
      ...(row.project ? { project: row.project } : {}),
      title: row.title || '',
      origin: row.origin || 'existing_thread',
      ...(row.run_id ? { runId: row.run_id } : {}),
      lifecycleState: row.lifecycle_state || 'running',
      ...(row.last_op_id ? { lastOpId: row.last_op_id } : {}),
      ...(row.last_op_mode ? { lastOpMode: row.last_op_mode } : {}),
      ...(row.delivery_phase ? { deliveryPhase: row.delivery_phase } : {}),
      lastVerifiedAt: Number(row.last_verified_at_ms || 0),
      lastConfirmedAt: Number(row.last_confirmed_at_ms || 0),
      watchEnabled,
      triggers: watchEnabled ? parseTaskTriggers(row.watch_triggers) : [],
      ...(row.watch_note ? { note: row.watch_note } : {}),
      watchExpiresAtMs: Number(row.watch_expires_at_ms || 0),
      mutedUntilMs,
      muted,
      ...(row.last_report_kind ? { lastReportKind: row.last_report_kind } : {}),
      ...(row.last_report_key ? { lastReportKey: row.last_report_key } : {}),
      ...(row.acked_report_key ? { ackedReportKey: row.acked_report_key } : {}),
      acked: Boolean(row.last_report_key && row.acked_report_key && row.last_report_key === row.acked_report_key),
      ...(row.last_steer_preview ? { lastSteerPreview: row.last_steer_preview } : {}),
      lastReportAt: Number(row.last_report_at_ms || 0),
      stateVersion: Number(row.state_version || 1),
      cancelled: row.cancelled_at_ms != null,
      ...(row.cancelled_at_ms != null ? { cancelledAt: Number(row.cancelled_at_ms) } : {}),
      createdAt: Number(row.created_at_ms || 0),
      updatedAt: Number(row.updated_at_ms || 0),
    };
  }

  function pruneExcessTasksForApp(appKey, nowMs) {
    const total = Number(stmts.countTasksByApp.get(appKey)?.cnt || 0);
    if (total <= MAX_TASKS_PER_DEVICE) return 0;
    const excess = total - MAX_TASKS_PER_DEVICE;
    const res = stmts.pruneOldNonWatchedTasks.run(appKey, nowMs, excess);
    return Number(res.changes || 0);
  }

  function resolveTaskRow(appKey, { watchId, taskId, target } = {}) {
    const id = typeof watchId === 'string' && watchId.trim()
      ? watchId.trim()
      : (typeof taskId === 'string' && taskId.trim() ? taskId.trim() : '');
    if (id) {
      const byId = toPlain(stmts.getTaskById.get(appKey, id));
      if (byId) return byId;
    }
    if (target && VALID_AGENTS.has(target.agent) && typeof target.id === 'string' && target.id) {
      return toPlain(stmts.getTaskByThread.get(appKey, target.agent, target.id, target.scope || ''));
    }
    return null;
  }

  function upsertTaskWatch(appKey, params) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    const agent = params?.agent;
    const threadId = params?.threadId;
    if (!VALID_AGENTS.has(agent) || typeof threadId !== 'string' || !threadId) {
      throw createButlerError('invalid_input', 400);
    }
    const scope = typeof params.scope === 'string' ? params.scope : '';
    const workspace = sanitizeWorkspace(params.workspace || '');
    const project = clean(params.project || '').slice(0, 100);
    const title = clean(params.title || '').slice(0, 220);
    const nowMs = Number(params.now || Date.now());

    const triggers = normalizeTaskTriggers(params.triggers);
    const requestingWatch = triggers.length > 0;
    const ttlMs = typeof params.ttlMs === 'number' && Number.isFinite(params.ttlMs) && params.ttlMs > 0
      ? Math.min(params.ttlMs, 7 * 24 * 60 * 60 * 1000)
      : DEFAULT_WATCH_TTL_MS;

    const noteRaw = typeof params.note === 'string' ? params.note : '';
    if (noteRaw.length > 200 || CONTROL_CHARS_RE.test(noteRaw)) {
      throw createButlerError('invalid_input', 400);
    }
    const watchNote = clean(noteRaw).slice(0, 200);

    const opId = typeof params.opId === 'string' && params.opId.trim() ? params.opId.trim() : null;
    const opHash = typeof params.opHash === 'string' && params.opHash.trim() ? params.opHash.trim().slice(0, 128) : null;
    const opMode = typeof params.opMode === 'string' && params.opMode.trim() ? params.opMode.trim().slice(0, 32) : null;
    const runId = typeof params.runId === 'string' && params.runId.trim() ? params.runId.trim().slice(0, 120) : null;
    const deliveryPhase = typeof params.deliveryPhase === 'string' && params.deliveryPhase.trim()
      ? params.deliveryPhase.trim().slice(0, 32)
      : (opId ? 'verified_pending' : null);

    // Reject opId reuse across different threads (or different payload hashes) with 409 op_conflict!
    if (opId) {
      const opOwner = toPlain(stmts.getTaskByAppOpId.get(appKey, opId));
      if (opOwner) {
        const sameThread =
          opOwner.agent === agent &&
          opOwner.thread_id === threadId &&
          (opOwner.scope || '') === scope;
        const hashConflict = Boolean(opHash && opOwner.last_op_hash && opOwner.last_op_hash !== opHash);
        if (!sameThread || hashConflict) {
          throw createButlerError('op_conflict', 409);
        }
      }
    }

    const requestedTaskId = typeof params.taskId === 'string' && params.taskId.trim() ? params.taskId.trim() : null;
    if (requestedTaskId) {
      const byTaskId = toPlain(stmts.getTaskById.get(appKey, requestedTaskId));
      if (
        byTaskId &&
        (byTaskId.agent !== agent || byTaskId.thread_id !== threadId || (byTaskId.scope || '') !== scope)
      ) {
        throw createButlerError('invalid_input', 400);
      }
    }

    const existing = toPlain(stmts.getTaskByThread.get(appKey, agent, threadId, scope));
    const existingWatchActive = Boolean(
      existing &&
      existing.cancelled_at_ms == null &&
      Number(existing.watch_enabled || 0) === 1 &&
      Number(existing.watch_expires_at_ms || 0) > nowMs,
    );

    if (requestingWatch && !existingWatchActive) {
      const activeCount = Number(stmts.countActiveWatchesByApp.get(appKey, nowMs)?.cnt || 0);
      if (activeCount >= MAX_ACTIVE_WATCHES_PER_DEVICE) {
        throw createButlerError('watch_limit_reached', 409);
      }
    }

    const defaultOrigin = opId
      ? 'butler_followup'
      : (requestingWatch ? 'existing_thread' : 'butler_followup');
    const origin = VALID_TASK_ORIGINS.has(params.origin)
      ? params.origin
      : (existing?.origin || defaultOrigin);

    const liveLifecycle = VALID_LIFECYCLE_STATES.has(params.lifecycleState)
      ? params.lifecycleState
      : (opId ? 'accepted' : (existing && existing.cancelled_at_ms == null ? existing.lifecycle_state : 'running'));

    const confirmedAt = params.confirmed === false
      ? Number(existing?.last_confirmed_at_ms || 0)
      : (opId || params.confirmed === true ? nowMs : Number(existing?.last_confirmed_at_ms || (requestingWatch ? nowMs : 0)));
    const watermarkMs = Number(params.threadWatermarkMs || 0);

    if (existing) {
      // Continuity-only update (triggers: []) preserves an already-active watch on the same thread!
      const nextWatchEnabled = requestingWatch ? 1 : (existingWatchActive ? 1 : 0);
      const nextTriggersJson = requestingWatch
        ? JSON.stringify(triggers)
        : (existingWatchActive ? existing.watch_triggers : '[]');
      const nextExpiresAt = requestingWatch
        ? nowMs + ttlMs
        : (existingWatchActive ? Number(existing.watch_expires_at_ms || 0) : 0);
      const nextNote = watchNote || existing.watch_note || '';

      stmts.updateTaskOnWatchUpsert.run(
        workspace || existing.workspace || '',
        project || existing.project || '',
        title || existing.title || '',
        origin,
        runId,
        liveLifecycle,
        opId,
        opHash,
        opMode,
        deliveryPhase,
        nowMs,
        confirmedAt,
        watermarkMs,
        nextWatchEnabled,
        nextTriggersJson,
        nextNote,
        nextExpiresAt,
        nowMs,
        appKey,
        existing.task_id,
      );
      const saved = toPlain(stmts.getTaskById.get(appKey, existing.task_id));
      return saved;
    }

    const taskId = requestedTaskId || `tsk_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    stmts.insertTask.run(
      taskId,
      appKey,
      agent,
      threadId,
      scope,
      workspace,
      project,
      title,
      origin,
      runId,
      liveLifecycle,
      opId,
      opHash,
      opMode,
      deliveryPhase,
      nowMs,
      confirmedAt,
      watermarkMs,
      requestingWatch ? 1 : 0,
      requestingWatch ? JSON.stringify(triggers) : '[]',
      watchNote,
      requestingWatch ? nowMs + ttlMs : 0,
      0,
      nowMs,
      nowMs,
    );
    pruneExcessTasksForApp(appKey, nowMs);
    return toPlain(stmts.getTaskById.get(appKey, taskId));
  }

  function removeWatch(appKey, { watchId, target, now = Date.now() } = {}) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    const existing = resolveTaskRow(appKey, { watchId, target });
    if (!existing) return { removed: false, row: null };
    if (!existing.last_op_id && Number(existing.muted_until_ms || 0) === 0) {
      stmts.deleteTaskById.run(appKey, existing.task_id);
      return {
        removed: true,
        row: { ...existing, watch_enabled: 0, watch_expires_at_ms: 0, watch_triggers: '[]', muted_until_ms: 0 },
      };
    }
    stmts.disableTaskWatch.run(now, appKey, existing.task_id);
    const updated = toPlain(stmts.getTaskById.get(appKey, existing.task_id));
    return { removed: true, row: updated };
  }

  function ackWatch(appKey, { watchId, target, alertKey, now = Date.now() } = {}) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    const existing = resolveTaskRow(appKey, { watchId, target });
    if (!existing) return null;
    const keyVal = typeof alertKey === 'string' && alertKey.trim() ? alertKey.trim().slice(0, 240) : null;
    stmts.ackTaskById.run(keyVal, now, appKey, existing.task_id);
    return toPlain(stmts.getTaskById.get(appKey, existing.task_id));
  }

  function muteWatch(appKey, { watchId, target, muted = true, ttlMs, title = '', project = '', workspace = '', now = Date.now() } = {}) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    let mutedUntilMs = 0;
    if (muted) {
      if (ttlMs === 0) {
        mutedUntilMs = -1; // Permanent mute until unmuted
      } else if (typeof ttlMs === 'number' && Number.isFinite(ttlMs) && ttlMs > 0) {
        mutedUntilMs = now + Math.min(ttlMs, 365 * 24 * 60 * 60 * 1000);
      } else {
        mutedUntilMs = endOfLocalDayMs(now);
      }
    }

    const existing = resolveTaskRow(appKey, { watchId, target });
    if (existing) {
      stmts.muteTaskById.run(mutedUntilMs, now, appKey, existing.task_id);
      return toPlain(stmts.getTaskById.get(appKey, existing.task_id));
    }

    if (!muted) return null;
    if (!target || !VALID_AGENTS.has(target.agent) || typeof target.id !== 'string' || !target.id) {
      throw createButlerError('invalid_input', 400);
    }
    const taskId = `tsk_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
    stmts.insertTask.run(
      taskId,
      appKey,
      target.agent,
      target.id,
      target.scope || '',
      sanitizeWorkspace(workspace || target.workspace || ''),
      clean(project || '').slice(0, 100),
      clean(title || '').slice(0, 220),
      'watch_only',
      null,
      'needs_me',
      null,
      null,
      null,
      null,
      now,
      0,
      0,
      0,
      '[]',
      '',
      0,
      mutedUntilMs,
      now,
      now,
    );
    pruneExcessTasksForApp(appKey, now);
    return toPlain(stmts.getTaskById.get(appKey, taskId));
  }

  function cancelTask(appKey, taskId, _reason = '', now = Date.now()) {
    if (!isValidAppKey(appKey)) throw createButlerError('expired', 401);
    if (typeof taskId !== 'string' || !taskId.trim()) throw createButlerError('invalid_input', 400);
    const id = taskId.trim();
    const existing = toPlain(stmts.getTaskById.get(appKey, id));
    if (!existing) return null;
    stmts.cancelTaskById.run(now, now, appKey, id);
    return toPlain(stmts.getTaskById.get(appKey, id));
  }

  function claimTaskWorker(appKey, taskId, { leaseToken = `wk_${randomUUID().replaceAll('-', '').slice(0, 16)}`, ttlMs = 30_000, now = Date.now() } = {}) {
    if (!isValidAppKey(appKey) || closed) return { claimed: false };
    return runInTransaction(() => {
      const res = stmts.claimTaskWorkerStmt.run(leaseToken, now + ttlMs, now, appKey, taskId, now);
      if (Number(res.changes || 0) !== 1) return { claimed: false };
      const task = toPlain(stmts.getTaskById.get(appKey, taskId));
      return {
        claimed: true,
        leaseToken,
        stateVersion: Number(task?.state_version || 1),
        epoch: getAuthority().epoch,
        task,
      };
    });
  }

  const ALLOWED_TASK_PATCH_COLS = new Set([
    'lifecycle_state',
    'delivery_phase',
    'run_id',
    'last_verified_at_ms',
    'last_confirmed_at_ms',
    'thread_watermark_ms',
    'last_report_kind',
    'last_report_key',
    'last_blocker_fp',
    'reported_kinds_mask',
    'last_steer_preview',
    'last_report_at_ms',
    'acked_report_key',
    'muted_until_ms',
    'watch_enabled',
    'watch_expires_at_ms',
    'updated_at_ms',
  ]);

  function commitTaskTransition(lease, gate, {
    appKey,
    taskId,
    expectedVersion,
    workerLease = null,
    releaseWorkerLease = false,
    patch = {},
    now = Date.now(),
  }) {
    if (!isValidAppKey(appKey) || typeof taskId !== 'string' || !taskId) {
      return { committed: false, changes: 0, reason: 'invalid_input' };
    }
    const setClauses = [];
    const values = [];
    for (const [col, val] of Object.entries(patch || {})) {
      if (!ALLOWED_TASK_PATCH_COLS.has(col)) continue;
      setClauses.push(`${col} = ?`);
      values.push(val);
    }
    if (!Object.prototype.hasOwnProperty.call(patch || {}, 'updated_at_ms')) {
      setClauses.push('updated_at_ms = ?');
      values.push(now);
    }
    if (releaseWorkerLease) {
      setClauses.push('worker_lease = NULL', 'lease_until_ms = 0');
    }
    setClauses.push('state_version = state_version + 1');

    const whereClauses = [
      'app_key = ?',
      'task_id = ?',
      'cancelled_at_ms IS NULL',
      'state_version = ?',
    ];
    values.push(appKey, taskId, Number(expectedVersion));
    if (workerLease) {
      whereClauses.push('worker_lease = ?');
      values.push(workerLease);
    }

    const sql = `UPDATE butler_tasks SET ${setClauses.join(', ')} WHERE ${whereClauses.join(' AND ')}`;
    const tx = commitWithLease(lease, gate, () => {
      const res = db.prepare(sql).run(...values);
      const changes = Number(res.changes || 0);
      if (changes !== 1) return { changes: 0, task: null };
      return { changes: 1, task: toPlain(stmts.getTaskById.get(appKey, taskId)) };
    });
    if (!tx.committed) {
      return { committed: false, changes: 0, reason: tx.reason };
    }
    if (tx.result.changes !== 1) {
      return { committed: false, changes: 0, reason: 'fenced_stale_or_cancelled' };
    }
    return { committed: true, changes: 1, task: tx.result.task };
  }

  function hasActiveWatchForAgent(agent, activeAppKeys, nowMs = Date.now()) {
    if (closed || !VALID_AGENTS.has(agent)) return false;
    if (!activeAppKeys || activeAppKeys.size === 0) return false;
    const auth = getAuthority();
    if (!auth.crawlerAllowed) return false;
    const rows = stmts.findActiveWatchesByAgent.all(agent, nowMs);
    return rows.some(r => activeAppKeys.has(r.app_key));
  }

  function findTasksByThread(agent, threadId, scope = '') {
    if (closed || !VALID_AGENTS.has(agent) || typeof threadId !== 'string' || !threadId) return [];
    if (scope) {
      return stmts.findTasksByThreadExact.all(agent, threadId, scope).map(toPlain);
    }
    return stmts.findTasksByThreadAnyScope.all(agent, threadId).map(toPlain);
  }

  function findRecentConfirmedTasks(appKey, { withinMs = 30 * 60 * 1000, now = Date.now() } = {}) {
    if (closed || !isValidAppKey(appKey)) return [];
    const cutoff = now - withinMs;
    return stmts.findRecentConfirmedTasksByApp.all(appKey, cutoff).map(toPlain);
  }

  function getIndexStats(liveTotalThreads = null) {
    if (closed) {
      return { indexedThreads: 0, totalThreads: 0, backfilledThreads: 0, totalChunks: 0, dbBytes: 0 };
    }
    const tStats = stmts.statsThreads.get();
    const cStats = stmts.statsChunks.get();
    const dbTotal = Number(tStats?.total || 0);
    return {
      indexedThreads: Number(tStats?.indexed || 0),
      totalThreads: liveTotalThreads != null ? Math.max(liveTotalThreads, dbTotal) : dbTotal,
      backfilledThreads: Number(tStats?.backfilled || 0),
      totalChunks: Number(cStats?.total || 0),
      dbBytes: getDbBytes(),
    };
  }

  function integrityCheck() {
    if (closed) return 'closed';
    const row = stmts.integrityCheck.get();
    return String(row?.integrity_check || 'error');
  }

  function ftsIntegrityCheck() {
    if (closed) return false;
    db.exec("INSERT INTO threads_fts(threads_fts) VALUES('integrity-check');");
    db.exec("INSERT INTO chunks_fts(chunks_fts) VALUES('integrity-check');");
    return true;
  }

  function close() {
    if (closed) return;
    closed = true;
    for (const lease of [...activeLeases.values()]) {
      lease.abortController.abort(new Error('store_closed'));
    }
    activeLeases.clear();
    try { db.close(); } catch { /* ignore */ }
  }

  return {
    db,
    dbPath,
    close,
    isClosed: () => closed,
    integrityCheck,
    ftsIntegrityCheck,
    getAuthority,
    acquireLease,
    commitWithLease,
    invalidateAuthority,
    runInTransaction,
    getThread: (threadKey) => (closed ? null : toPlain(stmts.getThread.get(threadKey))),
    listThreads: () => (closed ? [] : stmts.listThreads.all().map(toPlain)),
    upsertThreadRow,
    updateThreadBackfill,
    incrementMissingScans,
    deleteThread: (threadKey) => stmts.deleteThread.run(threadKey),
    getChunkFingerprints: (threadKey) => {
      if (closed) return new Set();
      return new Set(stmts.listChunkFps.all(threadKey).map(r => r.msg_fp));
    },
    upsertChunks,
    getChunksForThread: (threadKey) => (closed ? [] : stmts.getChunksForThread.all(threadKey).map(toPlain)),
    getDossier: (threadKey) => (closed ? null : toPlain(stmts.getDossier.get(threadKey))),
    getDeviceDossier,
    upsertDossierTierA,
    invalidateDossierTierB,
    upsertDeviceDossier,
    isTierBReusable,
    upsertConceptLinks,
    listConceptsForThread: (threadKey) => (closed ? [] : stmts.listConceptsForThread.all(threadKey).map(toPlain)),
    listDeviceConceptsForThread: (appKey, threadKey) =>
      (closed || !isValidAppKey(appKey) ? [] : stmts.listDeviceConceptsForThread.all(appKey, threadKey).map(toPlain)),
    refreshThreadTokens,
    listBindings,
    listBindingsPublic,
    upsertBinding,
    removeBinding,
    markBindingStale,
    touchBindingVerified,
    listFacts,
    listFactsPublic,
    upsertFact,
    removeFact,
    clearMemory,
    serializeUserMemory,
    searchThreadsFts,
    searchChunksFts,
    searchConceptLinks,
    enforceDiskCap,
    getIndexStats,
    // Phase 2 unified butler_tasks & watch methods
    formatPublicTask,
    upsertTaskWatch,
    removeWatch,
    ackWatch,
    muteWatch,
    cancelTask,
    claimTaskWorker,
    commitTaskTransition,
    hasActiveWatchForAgent,
    getTask: (appKey, taskId) => (closed || !isValidAppKey(appKey) ? null : toPlain(stmts.getTaskById.get(appKey, taskId))),
    findTaskByThread: (appKey, agent, threadId, scope = '') =>
      (closed || !isValidAppKey(appKey) ? null : toPlain(stmts.getTaskByThread.get(appKey, agent, threadId, scope))),
    findTasksByThread,
    findTasksByOpId: (opId) => (closed || typeof opId !== 'string' || !opId ? [] : stmts.findTasksByOpIdAnyApp.all(opId).map(toPlain)),
    findActiveWatchesByAgent: (agent, nowMs = Date.now()) =>
      (closed || !VALID_AGENTS.has(agent) ? [] : stmts.findActiveWatchesByAgent.all(agent, nowMs).map(toPlain)),
    findActiveTasksByAgent: (agent) =>
      (closed || !VALID_AGENTS.has(agent) ? [] : stmts.findActiveTasksByAgent.all(agent).map(toPlain)),
    listTasks: (appKey) => (closed || !isValidAppKey(appKey) ? [] : stmts.listTasksByApp.all(appKey).map(toPlain)),
    listTasksPublic: (appKey, nowMs = Date.now()) =>
      (closed || !isValidAppKey(appKey) ? [] : stmts.listTasksByApp.all(appKey).map(r => formatPublicTask(toPlain(r), nowMs))),
    listActiveWatches: (appKey, nowMs = Date.now()) =>
      (closed || !isValidAppKey(appKey) ? [] : stmts.listActiveWatchesByApp.all(appKey, nowMs).map(toPlain)),
    listSnapshotTasks: (appKey, nowMs = Date.now()) =>
      (closed || !isValidAppKey(appKey) ? [] : stmts.listSnapshotTasksByApp.all(appKey, nowMs, nowMs).map(toPlain)),
    countActiveWatches: (appKey, nowMs = Date.now()) =>
      (closed || !isValidAppKey(appKey) ? 0 : Number(stmts.countActiveWatchesByApp.get(appKey, nowMs)?.cnt || 0)),
    findRecentConfirmedTasks,
  };
}

export function messageFingerprint(msg) {
  return createHash('sha256')
    .update(`${msg?.role || ''}\0${msg?.time || ''}\0${msg?.text || ''}`)
    .digest('hex')
    .slice(0, 24);
}
