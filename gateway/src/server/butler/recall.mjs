import { clean, key, normal, sanitizeWorkspace } from './library.mjs';
import { cjkBigrams } from './passages.mjs';
import { assertNotSensitive, isQuarantinedLlmTermValid, tokenizeForFts } from './store.mjs';

const STALE_RESEARCH_AGE_MS = 72 * 60 * 60 * 1000;
const RESEARCH_TITLE_RE = /(?:调研|讨论|笔记|备忘|审阅|纪要|草稿|参考|research|memo|note|notes|review|discussion|survey)/i;
const POSITIVE_READ_INTENT_RE = /(?:进展|进度|怎么样|如何了?|到哪|做好了|做完|卡在哪|情况|有结果|搞定|什么结果|到哪一步|待处理|在等什么|等什么处理|最新|how.*going|progress|status of)/i;
const FORBIDDEN_FAST_LANE_RE = /(?:发给|转给|发消息|告诉|交代|帮我问|问一下|通知|催一下|让.+[做去查跑改写看发]|叫.+[做去查跑改写看发]|停止|暂停|取消|审批|批准|同意|拒绝|盯一下|盯住|提醒我|监控|记住|记一下|记下来|别忘|不要|别|不用|不是|非|send\s|tell\s|ask\s+.+\s+to\s|stop\s|cancel\s|approve\s|remember\s)/i;
const ROOT_MEMORY_CONFIRM_RE = /^(?:请|帮我|麻烦)?(?:帮我)?(?:记住|记一下|记下来|以后记住|请记住|别忘了记住)[：:，,\s]*(.+)$/;
const PREFERENCE_HINT_RE = /(?:简洁|简短|结论先行|先给结论|口吻|语气|风格|格式|称呼|不要太长|少废话|详细点|用中文|用英文|每次|以后回复|回复时)/;
const FOCUS_HINT_RE = /(?:重点关注|优先关注|最近主要做|当前重点|核心项目|主攻|主项目)/;
const END_DOSSIER_META_RE = /\s*<dossier_meta>([\s\S]{1,1200})<\/dossier_meta>\s*$/i;
const FTS_UNSAFE_RE = /[^\p{L}\p{N}_]/gu;
const RRF_K = 60;
const MAX_CHUNKS_PER_THREAD = 3;

export function isStaleResearchRow(row, now = Date.now()) {
  if (!row) return false;
  if (RESEARCH_TITLE_RE.test(row.title || '')) return true;
  if (row.updatedAt && (now - Number(row.updatedAt)) > STALE_RESEARCH_AGE_MS) return true;
  return false;
}

/**
 * Strict positive-intent whitelist for 1-Call Fast-Lane (skipping `plan` LLM).
 * NEVER fires for draft/send/control/watch/negation/memory-write/images/pins/ordinals/deictics.
 */
export function isStrictPositiveReadIntent(text, utterance, opts = {}) {
  if (opts.hasImages || opts.hasIntentHint || opts.hasExplicitPin || opts.hasLegacyPin) return false;
  if (utterance.ordinal !== null || utterance.deictic || utterance.barePronoun) return false;
  if (utterance.excludedTerms?.length || utterance.hasClauseSplit || utterance.noSend) return false;
  const raw = String(text || '').trim();
  if (!raw || raw.length > 160) return false;
  if (ROOT_MEMORY_CONFIRM_RE.test(raw)) return false;
  if (FORBIDDEN_FAST_LANE_RE.test(raw)) return false;
  return POSITIVE_READ_INTENT_RE.test(raw);
}

/**
 * Root-anchored memory capture detection ("记住...").
 * NEVER matches embedded instructions like "告诉 A 记住测 corner" (which stays draft!).
 */
export function detectRootMemoryConfirm(text) {
  const raw = String(text || '').trim();
  if (!raw || raw.length > 280) return null;
  const match = raw.match(ROOT_MEMORY_CONFIRM_RE);
  if (!match) return null;
  const body = match[1].trim().replace(/[。！!]+$/, '').trim();
  if (!body || body.length < 2) return null;
  try {
    assertNotSensitive(body);
  } catch {
    return { sensitiveRejected: true };
  }
  let category = 'fact';
  if (PREFERENCE_HINT_RE.test(body)) category = 'preference';
  else if (FOCUS_HINT_RE.test(body)) category = 'focus';
  const keyText = body.slice(0, 32);
  return {
    sensitiveRejected: false,
    memoryConfirm: {
      kind: 'fact',
      category,
      key: keyText,
      value: body.slice(0, 200),
      summary: body.slice(0, 120),
    },
  };
}

/**
 * Looks up confirmed bindings strictly scoped to caller's app_key (<= 30 rows, < 0.1ms).
 */
export function lookupConfirmedBinding(store, appKey, utterance, text, explicitAgent = '') {
  if (!store || !appKey) return null;
  const bindings = store.listBindings(appKey);
  if (!bindings.length) return null;

  const targetNorm = normal(utterance?.targetPhrase || '');
  const textNorm = normal(text || '');
  const haystack = targetNorm.length >= 2 ? targetNorm : textNorm;
  if (haystack.length < 2) return null;

  const matched = [];
  for (const b of bindings) {
    if (!b.alias_norm || b.alias_norm.length < 2) continue;
    if (explicitAgent && b.agent !== explicitAgent) continue;
    if (haystack.includes(b.alias_norm) || textNorm.includes(b.alias_norm)) {
      matched.push(b);
    }
  }
  if (!matched.length) return null;

  // Prefer longest alias match.
  const maxAliasLen = Math.max(...matched.map(b => b.alias_norm.length));
  let best = matched.filter(b => b.alias_norm.length === maxAliasLen);

  // If utterance mentions a project name matching a subset, narrow to that project.
  const projectNarrowed = best.filter(b => b.project_norm && b.project_norm.length >= 2 && textNorm.includes(b.project_norm));
  if (projectNarrowed.length) best = projectNarrowed;

  const primaryMatches = best.filter(b => b.role === 'primary');
  const secondaryBindings = best.filter(b => b.role === 'secondary');
  if (!primaryMatches.length) return null;

  return {
    alias: primaryMatches[0].alias_display,
    aliasNorm: primaryMatches[0].alias_norm,
    primaryMatches,
    secondaryBindings,
  };
}

/**
 * Live catalog verification for Fast Path 0 confirmed binding.
 * Incomplete/stale/cyclic/offline provider directories MUST fail transiently WITHOUT stamping stale_reason!
 */
export function verifyBindingAgainstBook(binding, book) {
  const rows = Array.isArray(book?.rows) ? book.rows : [];
  const missing = Array.isArray(book?.missing) ? book.missing : [];
  const issue = book?.agentIssues?.[binding.agent];

  if (missing.includes(binding.agent) || issue) {
    return {
      ok: false,
      transient: true,
      reason: (!issue || issue === 'provider_error') ? 'provider_unavailable' : 'directory_unverifiable',
    };
  }

  const byId = rows.filter(r => r.agent === binding.agent && r.id === binding.thread_id);
  if (!byId.length) {
    return { ok: false, transient: false, reason: 'not_found' };
  }

  let found;
  if (binding.scope) {
    found = byId.find(r => (r.scope || '') === binding.scope);
    if (!found) return { ok: false, transient: false, reason: 'scope_mismatch' };
  } else {
    if (binding.agent === 'claude' || byId.length !== 1) {
      return { ok: false, transient: false, reason: 'scope_mismatch' };
    }
    found = byId[0];
  }

  if (binding.workspace) {
    const wantWs = sanitizeWorkspace(binding.workspace) || binding.workspace;
    const liveWs = found.workspace || '';
    if (liveWs !== binding.workspace && liveWs !== wantWs) {
      return { ok: false, transient: false, reason: 'workspace_mismatch' };
    }
  }

  if (binding.project_norm && found.project) {
    const liveProjNorm = normal(found.project);
    if (liveProjNorm && liveProjNorm !== binding.project_norm) {
      return { ok: false, transient: false, reason: 'project_mismatch' };
    }
  }

  return { ok: true, transient: false, row: found };
}

function sanitizeFtsToken(tok) {
  return String(tok || '').normalize('NFKC').toLowerCase().replace(FTS_UNSAFE_RE, '');
}

/**
 * Builds sanitized tiered FTS5 queries (CJK phrase > CJK AND > CJK OR; Latin porter/prefix + identifier split).
 */
export function buildFtsQueries(inputs) {
  const rawList = Array.isArray(inputs) ? inputs : [inputs];
  const queries = []; // { fts, weight, kind }
  const seen = new Set();
  const push = (fts, weight, kind) => {
    if (!fts || seen.has(fts)) return;
    seen.add(fts);
    queries.push({ fts, weight, kind });
  };

  for (const raw of rawList) {
    const text = String(raw || '').trim();
    if (!text) continue;

    // 1. CJK tiered queries: phrase (w=2.0) > AND (w=1.1) > OR (w=0.6)
    const bigrams = cjkBigrams(text).map(sanitizeFtsToken).filter(t => t.length === 2);
    if (bigrams.length >= 2) {
      // Contiguous phrase on Han runs of >= 3 chars
      const hanRuns = text.normalize('NFKC').match(/\p{Script=Han}{3,}/gu) || [];
      for (const run of hanRuns.slice(0, 3)) {
        const runBigrams = [];
        for (let i = 0; i <= run.length - 2; i++) {
          const bg = sanitizeFtsToken(run.slice(i, i + 2));
          if (bg.length === 2) runBigrams.push(bg);
        }
        if (runBigrams.length >= 2) {
          push(`"${runBigrams.join(' ')}"`, 2.0, 'cjk_phrase');
        }
      }
      push(bigrams.slice(0, 6).map(b => `"${b}"`).join(' AND '), 1.1, 'cjk_and');
      push(bigrams.slice(0, 8).map(b => `"${b}"`).join(' OR '), 0.6, 'cjk_or');
    } else if (bigrams.length === 1) {
      push(`"${bigrams[0]}"`, 1.2, 'cjk_single');
    }

    // 2. Latin / Identifier queries: identifier split + porter stem + prefix *
    const latinSegments = text.normalize('NFKC').match(/[A-Za-z0-9_]{2,64}/g) || [];
    const latinTerms = [];
    for (const seg of latinSegments) {
      const low = sanitizeFtsToken(seg);
      if (low.length >= 2) latinTerms.push(low);
      if (seg.includes('_')) {
        for (const p of seg.split('_')) {
          const ps = sanitizeFtsToken(p);
          if (ps.length >= 2) latinTerms.push(ps);
        }
      }
    }
    const uniqueLatin = [...new Set(latinTerms)].slice(0, 8);
    if (uniqueLatin.length >= 2) {
      // Exact/porter AND first, then prefix OR
      push(uniqueLatin.slice(0, 4).map(t => `"${t}"`).join(' AND '), 1.8, 'latin_and');
      push(uniqueLatin.slice(0, 6).map(t => (t.length >= 3 ? `${t}*` : `"${t}"`)).join(' OR '), 1.2, 'latin_or');
    } else if (uniqueLatin.length === 1) {
      const t = uniqueLatin[0];
      push(t.length >= 3 ? `${t}*` : `"${t}"`, 1.7, 'latin_single');
    }

    // 3. Version tokens (e.g. 0.8.0 -> v0_8_0)
    for (const m of text.matchAll(/(?<![\d.])(\d+)\.(\d+)\.(\d+)(?!\d|\.\d)/g)) {
      push(`"v${m[1]}_${m[2]}_${m[3]}"`, 2.0, 'version');
    }
  }

  return queries;
}

function extractQueryConceptNorms(inputs) {
  const norms = new Set();
  for (const raw of inputs) {
    const s = String(raw || '').trim();
    if (!s) continue;
    const full = normal(s);
    if (full.length >= 2 && full.length <= 32) norms.add(full);
    for (const seg of (s.match(/[A-Za-z0-9_]{2,32}|\p{Script=Han}{2,12}/gu) || [])) {
      const n = normal(seg);
      if (n.length >= 2) norms.add(n);
      if (seg.includes('_')) {
        for (const p of seg.split('_')) {
          const pn = normal(p);
          if (pn.length >= 2) norms.add(pn);
        }
      }
    }
    for (const bg of cjkBigrams(s)) norms.add(bg);
  }
  return [...norms];
}

/**
 * Hybrid L1 (FTS5 threads + chunks with 3-chunk/thread diversity cap) + L2 (concept_links)
 * + Live Catalog metadata fusion via RRF (k=60), strictly intersected with live catalog!
 */
export function hybridRecall({
  store,
  book,
  query,
  rawText = '',
  extraTerms = [],
  agent = '',
  excludedKeys = new Set(),
  allowLlmConcepts = true,
  appKey = null,
  now = Date.now(),
}) {
  const liveRows = (book?.rows || []).filter(r => (!agent || r.agent === agent) && !excludedKeys.has(key(r)));
  const liveByKey = new Map(liveRows.map(r => [key(r), r]));
  if (!liveRows.length) {
    return {
      hits: [],
      chunkEvidence: new Map(),
      strongHit: false,
      needsL3Expansion: false,
      onlyStaleResearch: false,
      matchedByTitleOrExact: false,
    };
  }

  const allInputs = [query, ...extraTerms].filter(v => typeof v === 'string' && v.trim().length >= 2);
  const effectiveInputs = allInputs.length ? allInputs : [rawText].filter(v => typeof v === 'string' && v.trim().length >= 2);
  const ftsQueries = buildFtsQueries(effectiveInputs);

  const scores = new Map(); // threadKey -> RRF score
  const matchedKinds = new Map(); // threadKey -> Set<string>
  const chunkEvidence = new Map(); // threadKey -> { beforeCursor, pageOrder, msgFp, query }
  const addScore = (tk, delta, kindTag) => {
    if (!liveByKey.has(tk)) return;
    scores.set(tk, (scores.get(tk) || 0) + delta);
    let set = matchedKinds.get(tk);
    if (!set) { set = new Set(); matchedKinds.set(tk, set); }
    set.add(kindTag);
  };

  // L1A: threads_fts
  for (const q of ftsQueries) {
    const tHits = store.searchThreadsFts(q.fts, 30);
    tHits.forEach((row, idx) => {
      addScore(row.thread_key, (q.weight * 1.15) / (RRF_K + idx + 1), `threads_${q.kind}`);
    });
  }

  // L1B: chunks_fts with strict <= 3 chunks per thread diversity cap
  for (const q of ftsQueries) {
    const cHits = store.searchChunksFts(q.fts, 80);
    const perThreadCount = new Map();
    let effectiveRank = 0;
    for (const row of cHits) {
      if (!liveByKey.has(row.thread_key)) continue;
      const count = perThreadCount.get(row.thread_key) || 0;
      if (count >= MAX_CHUNKS_PER_THREAD) continue;
      perThreadCount.set(row.thread_key, count + 1);
      effectiveRank += 1;
      addScore(row.thread_key, (q.weight * 1.0) / (RRF_K + effectiveRank), `chunks_${q.kind}`);
      if (!chunkEvidence.has(row.thread_key)) {
        chunkEvidence.set(row.thread_key, {
          beforeCursor: row.before_cursor || undefined,
          pageOrder: Number(row.page_order || 0),
          msgFp: row.msg_fp,
          query: effectiveInputs[0] || query || rawText,
        });
      }
    }
  }

  // L2: concept_links (host deterministic w<=1.3 + caller's device_concept_links w<=0.6 ONLY!)
  const conceptNorms = extractQueryConceptNorms(effectiveInputs);
  if (conceptNorms.length) {
    const cLinks = store.searchConceptLinks(conceptNorms, {
      allowLlm: allowLlmConcepts && Boolean(appKey),
      appKey,
      limit: 50,
    });
    cLinks.forEach((link, idx) => {
      const w = link.provenance === 'llm_dossier' ? Math.min(0.6, Number(link.weight || 0.55)) : Math.min(1.3, Number(link.weight || 1.1));
      addScore(link.thread_key, w / (RRF_K + idx + 1), `concept_${link.provenance}`);
    });
  }

  // Live catalog direct metadata boost (ensures brand-new unindexed threads still match by title/project!)
  const qNorms = effectiveInputs.map(normal).filter(v => v.length >= 2);
  let matchedByTitleOrExact = false;
  for (const r of liveRows) {
    const tk = key(r);
    const titleNorm = normal(r.title);
    const projNorm = normal(r.project);
    const wsNorm = normal(r.workspace);
    for (const qn of qNorms) {
      if (titleNorm && (titleNorm === qn || (qn.length >= 3 && titleNorm.includes(qn)) || (titleNorm.length >= 3 && qn.includes(titleNorm)))) {
        addScore(tk, 2.2 / (RRF_K + 1), 'live_title');
        matchedByTitleOrExact = true;
      } else if (projNorm && projNorm.length >= 3 && (projNorm === qn || qn.includes(projNorm))) {
        addScore(tk, 1.0 / (RRF_K + 3), 'live_project');
      } else if (wsNorm && wsNorm.length >= 3 && qn.includes(wsNorm)) {
        addScore(tk, 0.8 / (RRF_K + 5), 'live_workspace');
      }
    }
  }

  // Bounded freshness tie-breaker (<= 0.0025 so relevance always wins, fresher wins ties).
  const ranked = [...scores.entries()].map(([tk, baseScore]) => {
    const row = liveByKey.get(tk);
    const ageHours = Math.max(0, (now - Number(row.updatedAt || 0)) / 3_600_000);
    const freshness = 0.0025 / (1 + ageHours / 48);
    return {
      row,
      tk,
      score: baseScore + freshness,
      kinds: matchedKinds.get(tk) || new Set(),
    };
  }).sort((a, b) => b.score - a.score || b.row.updatedAt - a.row.updatedAt);

  const hits = ranked.map(item => item.row);
  const topHits = hits.slice(0, 3);
  const onlyStaleResearch = topHits.length > 0 && topHits.every(r => isStaleResearchRow(r, now));
  const topKeySet = new Set(topHits.map(key));
  const hasFresherUnmatchedPeer = liveRows.some(r => !topKeySet.has(key(r)) && !isStaleResearchRow(r, now));

  const queryHasCjk = /\p{Script=Han}/u.test(query || rawText);
  const queryHasLatin = /[A-Za-z]{2,}/.test(query || rawText);
  const hasFresherLatinPeer = liveRows.some(r =>
    !topKeySet.has(key(r)) &&
    !isStaleResearchRow(r, now) &&
    /[A-Za-z][A-Za-z0-9_]{1,}/.test(`${r.title} ${r.project}`),
  );

  // Trigger L3 bilingual/acronym expansion when:
  // (a) L1+L2 returns 0 hits, OR
  // (b) all top hits are stale/research memos while fresher peers exist, OR
  // (c) CJK-only query has zero English/identifier overlap while fresher Latin-titled peers exist.
  const needsL3Expansion =
    extraTerms.length === 0 && (
      hits.length === 0 ||
      (onlyStaleResearch && hasFresherUnmatchedPeer) ||
      (queryHasCjk && !queryHasLatin && onlyStaleResearch && hasFresherLatinPeer)
    );

  // Strong hit suitable for 1-Call Fast-Lane (no L3 expansion needed, strong non-stale hit).
  const strongHit =
    hits.length > 0 &&
    !needsL3Expansion &&
    !onlyStaleResearch &&
    ranked[0].score >= (1.1 / (RRF_K + 2));

  return {
    hits,
    chunkEvidence,
    strongHit,
    needsL3Expansion,
    onlyStaleResearch,
    matchedByTitleOrExact,
  };
}

/**
 * Extracts and strictly validates optional end-anchored <dossier_meta>{...}</dossier_meta>.
 * Strips the tag from the user-visible reply and drops poisoned/invalid metadata silently.
 */
export function extractDossierMeta(rawReply) {
  const text = String(rawReply || '');
  const match = text.match(END_DOSSIER_META_RE);
  if (!match) {
    return { cleanReply: text.trim(), meta: null, rejected: false };
  }
  const cleanReply = text.slice(0, match.index).trim();
  let parsed;
  try {
    parsed = JSON.parse(match[1].trim());
  } catch {
    return { cleanReply, meta: null, rejected: true };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { cleanReply, meta: null, rejected: true };
  }

  const stageRaw = typeof parsed.stage === 'string' ? parsed.stage.trim() : '';
  const milestoneRaw = typeof parsed.milestone === 'string' ? parsed.milestone.trim() : '';
  const termsRaw = Array.isArray(parsed.terms) ? parsed.terms : [];

  // Validate fields against sensitivity & injection checks.
  try {
    if (stageRaw) {
      if (stageRaw.length > 120 || /[<>{}]/.test(stageRaw)) return { cleanReply, meta: null, rejected: true };
      assertNotSensitive(stageRaw);
    }
    if (milestoneRaw) {
      if (milestoneRaw.length > 200 || /[<>{}]/.test(milestoneRaw)) return { cleanReply, meta: null, rejected: true };
      assertNotSensitive(milestoneRaw);
    }
  } catch {
    return { cleanReply, meta: null, rejected: true };
  }

  const validTerms = [];
  for (const t of termsRaw) {
    if (typeof t !== 'string') return { cleanReply, meta: null, rejected: true };
    if (!isQuarantinedLlmTermValid(t)) return { cleanReply, meta: null, rejected: true };
    if (validTerms.length < 3) validTerms.push(t.trim());
  }

  if (!stageRaw && !milestoneRaw && !validTerms.length) {
    return { cleanReply, meta: null, rejected: false };
  }

  return {
    cleanReply,
    meta: {
      currentStage: stageRaw,
      latestMilestone: milestoneRaw,
      terms: validTerms,
    },
    rejected: false,
  };
}

export function buildUnverifiedPrimaryNotice(unsyncedScope = '') {
  const scopePart = unsyncedScope ? `（未完全同步范围：${unsyncedScope}）` : '';
  return `提示：本次仅核对到较早的调研/讨论记录，当前项目主线程尚未确认，最新执行进度未核实${scopePart}。若下方某条是主线程，可点「记作主线程」锁定。`;
}
