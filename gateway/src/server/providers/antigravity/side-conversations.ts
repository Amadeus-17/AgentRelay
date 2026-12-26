import type { CatalogueEntry } from './catalog.js';
import { openTranscript, visibleAntigravityUserText } from './history.js';

interface Step { step: number; ts: number; snippet: string }
interface FirstUser { step: number; ts: number; text: string }
interface Transcript {
  mtimeMs: number;
  size: number;
  steps: Step[];
  first?: FirstUser;
  hiddenSwarm: boolean;
  complete: boolean;
}
export interface SideConversationMeta { id: string; title: string }

const headLines = 30;
const dispatchMessage = /<SYSTEM_MESSAGE>[\s\S]*\[Message\][^\n]*sender=[a-z0-9_-]{8,}/i;

export function isHiddenSwarmAntigravityTitle(title?: string) {
  return /^Swarm\s+/i.test(title ?? '');
}

function words(text: string) {
  return new Set(text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu));
}

function matchParent(first: FirstUser, parents: Map<string, Transcript>, catalogue: Map<string, CatalogueEntry>) {
  const tokens = words(first.text);
  const matches = [];
  for (const [id, parent] of parents) {
    let i = parent.steps.length - 1;
    while (i >= 0 && parent.steps[i]!.ts > first.ts) i--;
    const prev = parent.steps[i];
    if (!prev) continue;
    const diff = first.step - prev.step;
    if (diff < 1 || diff > 4) continue;
    const title = catalogue.get(id)?.title || parent.first?.text || '';
    const overlap = [...words(title + ' ' + prev.snippet)].filter(word => tokens.has(word)).length;
    matches.push({ id, distance: Math.abs(diff - 2), overlap, gap: first.ts - prev.ts });
  }
  return matches.sort((a, b) => a.distance - b.distance || b.overlap - a.overlap || a.gap - b.gap)[0]?.id;
}

type Scan = 'head' | 'untitled' | 'parent';

// An untitled side only needs its first input. A later title can make the
// same transcript a parent, in which case matching needs all of its steps.
function headSuffices(mode: Scan, info: Transcript) {
  return mode === 'head' || (mode === 'untitled' && (info.hiddenSwarm || (info.first?.step ?? 0) >= 2));
}

async function scan(root: string, id: string, mode: Scan, cached?: Transcript) {
  const file = await openTranscript(root, id);
  if (!file) return;
  try {
    const { mtimeMs, size } = await file.stat();
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size &&
        (cached.complete || headSuffices(mode, cached))) return cached;
    const info: Transcript = { mtimeMs, size, steps: [], hiddenSwarm: false, complete: true };
    let lines = 0;
    for await (const line of file.readLines({ autoClose: false })) {
      // Count physical lines, including malformed or unfinished records. An explicit
      // input anywhere in the head takes precedence over an earlier dispatch.
      lines++;
      let row;
      try { row = JSON.parse(line.replace(/^\uFEFF/, '')); } catch { /* Skip this record. */ }
      if (row) {
        const step = Number.isSafeInteger(row.step_index) && row.step_index >= 0 ? row.step_index : NaN;
        const ts = typeof row.created_at === 'string' ? Date.parse(row.created_at) : NaN;
        const content = typeof row.content === 'string' ? row.content : '';
        if (!info.first && row.type === 'USER_INPUT' && row.source === 'USER_EXPLICIT') {
          if (lines <= headLines) info.hiddenSwarm = false;
          const sentence = visibleAntigravityUserText(content)?.trim().split(/(?<=[。！？!?])|(?<=\.)\s|\r?\n/, 1)[0] ?? '';
          info.first = { step, ts, text: Array.from(sentence).slice(0, 80).join('') };
        } else if (lines <= headLines && !info.first && row.type === 'SYSTEM_MESSAGE' && row.source === 'SYSTEM' &&
                   dispatchMessage.test(content)) info.hiddenSwarm = true;
        if (Number.isFinite(step) && Number.isFinite(ts)) info.steps.push({ step, ts, snippet: content.slice(0, 200) });
      }
      if (lines === headLines && headSuffices(mode, info)) {
        info.complete = false;
        break;
      }
    }
    return info;
  } finally {
    await file.close();
  }
}

// Keep the cache scoped to one provider. A catalogue title change always reclassifies the entry.
export function createSideIndex() {
  const cache = new Map<string, Transcript>();
  let root: string | undefined;
  async function load(transcriptRoot: string, id: string, mode: Scan) {
    if (root !== transcriptRoot) cache.clear();
    root = transcriptRoot;
    const info = await scan(transcriptRoot, id, mode, cache.get(id)).catch(() => undefined);
    if (root === transcriptRoot) {
      if (info) cache.set(id, info);
      else cache.delete(id);
    }
    return info;
  }
  async function read(catalogue: Map<string, CatalogueEntry>, transcriptRoot: string) {
    if (root !== transcriptRoot) cache.clear();
    root = transcriptRoot;
    for (const id of cache.keys()) if (!catalogue.has(id)) cache.delete(id);
    const sideByParent = new Map<string, SideConversationMeta[]>();
    const parentBySide = new Map<string, { parentId: string; title: string }>();
    const hiddenIds = new Set<string>();
    const parents = new Map<string, Transcript>();
    const candidates = new Map<string, FirstUser>();
    const titled: string[] = [];
    for (const [id, entry] of catalogue) {
      if (isHiddenSwarmAntigravityTitle(entry.title)) { hiddenIds.add(id); continue; }
      if (entry.title?.trim()) { titled.push(id); continue; }
      const info = await load(transcriptRoot, id, 'untitled');
      if (info?.hiddenSwarm) { hiddenIds.add(id); continue; }
      if (!info?.first) continue;
      if (info.first.step <= 1) parents.set(id, info);
      else if (info.first.step >= 2 && Number.isFinite(info.first.ts)) candidates.set(id, info.first);
    }
    if (candidates.size) for (const id of titled) {
      const info = await load(transcriptRoot, id, 'parent');
      if (info) parents.set(id, info);
    }
    for (const [id, first] of candidates) {
      const parentId = matchParent(first, parents, catalogue);
      if (!parentId) continue;
      const title = first.text || '侧边对话';
      const items = sideByParent.get(parentId) ?? [];
      items.push({ id, title });
      sideByParent.set(parentId, items);
      parentBySide.set(id, { parentId, title });
    }
    return { sideByParent, parentBySide, hiddenIds };
  }
  // Polls and approvals can run before the first list request. They only need
  // the header, never the full set of parent histories used to match /btw.
  read.hiddenSwarm = async (transcriptRoot: string, id: string, stamp: Pick<Transcript, 'mtimeMs' | 'size'>) => {
    const cached = root === transcriptRoot && cache.get(id);
    if (cached && stamp.mtimeMs === cached.mtimeMs && stamp.size === cached.size) return cached.hiddenSwarm;
    return (await load(transcriptRoot, id, 'head'))?.hiddenSwarm ?? false;
  };
  return read;
}
