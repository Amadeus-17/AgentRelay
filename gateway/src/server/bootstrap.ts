import type { ClientRpcMethod } from '../shared/protocol.js';
import { readCompleteCatalog, type CatalogSnapshot } from '../shared/catalog.js';

type Request = (method: ClientRpcMethod, params: unknown) => Promise<unknown>;

export async function withReadDeadline<T>(read: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  try {
    return await Promise.race([
      read,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Native read timed out. Please retry.')), 8000);
      })
    ]);
  } finally {
    clearTimeout(timer!);
  }
}

export function readThreadListPage(request: Request, cursor: string | null = null, archived = false) {
  return request('thread/list', {
    limit: cursor ? 200 : 50, sortKey: 'updated_at', sortDirection: 'desc',
    useStateDbOnly: true, modelProviders: [], archived,
    ...(cursor ? { cursor } : {})
  });
}

export class MetadataReader {
  private entries = new Map<string, { promise: Promise<unknown>; completedAt: number | null }>();

  // Only a complete, visible Desktop catalog may authorize new phone effort
  // names. Keep it for the phone picker lifetime, without extending page TTLs.
  private modelSnapshot?: CatalogSnapshot<unknown> | undefined;
  private modelGeneration = 0;

  constructor(private request: Request) {}

  async models(): Promise<CatalogSnapshot<unknown>> {
    const generation = this.modelGeneration;
    const snapshot = await readCompleteCatalog(this.read, 'models');
    if (generation !== this.modelGeneration) throw new Error('Model catalog changed during read.');
    this.modelSnapshot = snapshot;
    return snapshot;
  }

  cachedModels(): readonly unknown[] | undefined {
    const snapshot = this.modelSnapshot;
    if (snapshot && Date.now() - snapshot.fetchedAt < 5 * 60_000) return snapshot.data;
  }

  read: Request = (method, params) => {
    if (method !== 'model/list' && method !== 'project/list') return this.request(method, params);
    const key = `${method}:${JSON.stringify(params)}`;
    const previous = this.entries.get(key);
    if (previous && (previous.completedAt === null || Date.now() - previous.completedAt < 5000)) {
      return previous.promise;
    }
    for (const [id, item] of this.entries) if (item.completedAt !== null && Date.now() - item.completedAt >= 5000) this.entries.delete(id);
    if (!this.entries.has(key) && this.entries.size >= 128) return Promise.reject(new Error('Too many pending catalog requests.'));
    const entry = { promise: withReadDeadline(this.request(method, params)), completedAt: null as number | null };
    this.entries.set(key, entry);
    // Bridge the bootstrap-to-WebSocket gap, including responses that finish
    // while the browser is still receiving the first task page.
    void entry.promise.then(
      () => { entry.completedAt = Date.now(); },
      () => { if (this.entries.get(key) === entry) this.entries.delete(key); }
    );
    return entry.promise;
  };

  clear = (method?: 'model/list' | 'project/list'): void => {
    if (!method || method === 'model/list') {
      this.modelGeneration++;
      this.modelSnapshot = undefined;
    }
    if (!method) this.entries.clear();
    else for (const key of this.entries.keys()) {
      if (key.startsWith(`${method}:`)) this.entries.delete(key);
    }
  };
}

export async function readWorkspaceBootstrap(
  request: Request
) {
  const read = async (method: ClientRpcMethod, params: unknown) => {
    let timer: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        request(method, params),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Initial metadata is not ready.')), 1500);
        })
      ]);
    } finally {
      clearTimeout(timer!);
    }
  };
  const threads = readThreadListPage(read).catch(() => null);
  let models: unknown = null;
  let projects: unknown = null;
  void readCompleteCatalog(read, 'models').then(value => { models = value; }, () => {});
  void readCompleteCatalog(read, 'projects').then(value => { projects = value; }, () => {});
  return {
    threads: await threads,
    models,
    projects
  };
}
