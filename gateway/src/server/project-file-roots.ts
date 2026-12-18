import { readCompleteCatalog } from '../shared/catalog.js';
import type { ClientRpcMethod } from '../shared/rpc-methods.js';
import { readCatalogue } from './providers/antigravity/catalog.js';
import { defaultConfigPath, installationEnabled, loadConfig } from './providers/antigravity/state.js';

export function projectFileRoots(read: (method: ClientRpcMethod, params: unknown) => Promise<unknown>, explicitRoot?: string) {
  let cached: { at: number; roots: string[] } | undefined;
  let pending: Promise<string[]> | undefined;
  const paths = (entry: unknown): string[] => {
    if (!entry || typeof entry !== 'object') return [];
    const p = entry as Record<string, unknown>;
    const roots = Array.isArray(p.roots) ? p.roots.slice(0, 100).flatMap(root =>
      root && typeof root === 'object' && typeof root.path === 'string' ? [root.path] : []) : [];
    return [p.cwd, p.path, p.rootPath, p.workspace, ...roots, ...(Array.isArray(p.workspaces) ? p.workspaces.slice(0, 100) : [])]
      .filter((value): value is string => typeof value === 'string' && value.length <= 4096);
  };
  return async (): Promise<string[]> => {
    if (cached && Date.now() - cached.at < 5000) return cached.roots;
    if (pending) return pending;
    pending = (async () => {
      const [codex, antigravity] = await Promise.allSettled([
        readCompleteCatalog(read, 'projects', { maxPages: 20 }),
        (async () => {
          const config = await loadConfig(defaultConfigPath());
          if (!config || !await installationEnabled(config)) return [] as string[];
          if (config.project) return paths(config.project);
          return [...(await readCatalogue(config)).items.values()].flatMap(entry => paths(entry.project));
        })(),
      ]);
      const roots = [...new Set([...(explicitRoot ? [explicitRoot] : []),
        ...(codex.status === 'fulfilled' ? codex.value.data.flatMap(paths) : []),
        ...(antigravity.status === 'fulfilled' ? antigravity.value : [])])].slice(0, 4096);
      cached = { at: Date.now(), roots };
      return roots;
    })().finally(() => { pending = undefined; });
    return pending;
  };
}
