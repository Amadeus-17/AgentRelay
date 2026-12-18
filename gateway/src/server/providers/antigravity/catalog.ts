import path from 'node:path';
import { readLocal, record, utc, uuid, type Conversation, type Project, type ProviderConfig } from './state.js';

export interface CatalogueEntry {
  id: string;
  project: Project;
  title?: string;
  updatedAt: string;
  hasHistory: boolean;
}

interface Catalogue {
  items: Map<string, CatalogueEntry>;
  indexing: boolean;
}

const blank = (): Catalogue => ({ items: new Map(), indexing: true });
const parsed = new Map<string, { text: string; result: Catalogue }>();

export async function readCatalogue(config: ProviderConfig): Promise<Catalogue> {
  if (config.scope !== 'global' || !config.installationId) return blank();
  let snap;
  let text: string;
  const key = `${config.directory}\0${config.installationId}`;
  try {
    text = await readLocal(path.join(config.directory, 'catalog.json'), config.directory, 16 * 1024 * 1024);
    const cached = parsed.get(key);
    if (cached?.text === text) return { ...cached.result, items: new Map(cached.result.items) };
    snap = record(JSON.parse(text));
  } catch { return blank(); }
  if (snap.installationId !== config.installationId || !Array.isArray(snap.items)) return blank();
  const items = new Map<string, CatalogueEntry>();
  for (const input of snap.items) {
    const raw = record(input);
    const project = record(raw.project);
    const updatedAt = utc(raw.updatedAt);
    if (typeof raw.id !== 'string' || !uuid.test(raw.id) || !updatedAt ||
        typeof project.id !== 'string' || !/^[a-z\d_-]{1,100}$/i.test(project.id) ||
        typeof project.name !== 'string' || !project.name.trim()) continue;
    const workspaces = Array.isArray(project.workspaces)
      ? project.workspaces.filter(localPath).slice(0, 16) : [];
    const workspace = localPath(project.workspace) ? project.workspace : workspaces[0];
    const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim().slice(0, 160) : undefined;
    items.set(raw.id.toLowerCase(), { id: raw.id.toLowerCase(), project: {
      id: project.id.toLowerCase(), name: project.name.trim().slice(0, 160), ...(workspace ? { workspace } : {}),
      ...(workspaces.length ? { workspaces } : {}),
    }, updatedAt, hasHistory: raw.hasHistory === true, ...(title ? { title } : {}) });
  }
  const result = { items, indexing: snap.indexing === true };
  parsed.set(key, { text, result });
  while (parsed.size > 2) parsed.delete(parsed.keys().next().value!);
  return { ...result, items: new Map(items) };
}

function localPath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 4096 && !value.includes('\0') && path.isAbsolute(value);
}

export function globalConversations(catalogue: Catalogue, observed: Map<string, Conversation>): Map<string, Conversation> {
  const conversations = new Map<string, Conversation>();
  for (const item of catalogue.items.values()) {
    const native = observed.get(item.id);
    if (native) conversations.set(item.id, { ...native, updatedAt:
      item.updatedAt > native.updatedAt ? item.updatedAt : native.updatedAt });
    else conversations.set(item.id, { id: item.id, updatedAt: item.updatedAt, revision: null,
      canSteer: false, lastEvent: item.id, status: 'unobserved' });
  }
  return conversations;
}

