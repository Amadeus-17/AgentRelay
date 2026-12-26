import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Request, Response } from 'express';

const ALLOWED_EXT = new Set(['.js', '.json', '.moc3', '.png', '.webp', '.jpg', '.mp3', '.wav', '.ogg', '.md']);
const MIME_BY_EXT: Record<string, string> = {
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.moc3': 'application/octet-stream',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.jpg': 'image/jpeg',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.md': 'text/markdown; charset=utf-8',
};

export function defaultLive2dRoot(): string | undefined {
  if (process.env.DESKDUO_BUTLER_LIVE2D_DIR) return process.env.DESKDUO_BUTLER_LIVE2D_DIR;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    return path.join(process.env.LOCALAPPDATA, 'DeskDuo', 'butler', 'live2d');
  }
  return undefined;
}

export interface Live2dManifestFile {
  path: string;
  size: number;
}

export interface Live2dManifest {
  ready: boolean;
  modelId: string;
  credit: string;
  coreFile: string;
  modelEntry: string;
  backdropFile?: string;
  logoFile?: string;
  voiceClips: Record<string, string[]>;
  files: Live2dManifestFile[];
}

const AUDIO_EXT = new Set(['.ogg', '.mp3', '.wav']);

async function collectFiles(root: string, relBase = ''): Promise<Live2dManifestFile[]> {
  const dir = relBase ? path.join(root, relBase) : root;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const out: Live2dManifestFile[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith('_') || entry.name.startsWith('.')) continue;
    const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...await collectFiles(root, rel));
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (!ALLOWED_EXT.has(ext)) continue;
      const info = await stat(path.join(root, rel)).catch(() => undefined);
      if (info?.isFile() && info.size > 0 && info.size <= 32 * 1024 * 1024) {
        out.push({ path: rel, size: info.size });
      }
    }
  }
  return out;
}

export async function readLive2dManifest(root = defaultLive2dRoot()): Promise<Live2dManifest> {
  const base: Live2dManifest = {
    ready: false,
    modelId: 'amadeus-kurisu',
    credit: 'Amadeus Makise Kurisu Live2D (lab coat) & voice pack staged locally',
    coreFile: 'live2dcubismcore.min.js',
    modelEntry: 'amadeus-kurisu/kurisu.model3.json',
    voiceClips: {},
    files: [],
  };
  if (!root) return base;
  const files = await collectFiles(root);
  files.sort((a, b) => a.path.localeCompare(b.path));
  const pathSet = new Set(files.map(f => f.path));
  const hasCore = pathSet.has(base.coreFile);
  const hasModel = pathSet.has(base.modelEntry);
  const backdropFile = pathSet.has('bg/amadeus-grid.png') ? 'bg/amadeus-grid.png' : undefined;
  const logoFile = pathSet.has('bg/amadeus-logo.png') ? 'bg/amadeus-logo.png' : undefined;
  const voiceClips: Record<string, string[]> = {};
  for (const f of files) {
    const m = /^voices\/([a-z0-9_]+)\/[^/]+$/i.exec(f.path);
    if (!m) continue;
    const ext = path.extname(f.path).toLowerCase();
    if (!AUDIO_EXT.has(ext)) continue;
    const slot = m[1]!;
    (voiceClips[slot] ??= []).push(f.path);
  }
  return {
    ...base,
    ...(backdropFile ? { backdropFile } : {}),
    ...(logoFile ? { logoFile } : {}),
    voiceClips,
    ready: hasCore && hasModel,
    files,
  };
}

export async function serveLive2dFile(req: Request, res: Response, relPath: string, root = defaultLive2dRoot()) {
  if (!root) { res.status(404).json({ error: 'Live2D 资源目录未配置。' }); return; }
  const clean = relPath.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!clean || clean.includes('..') || clean.includes('\0') || /[\x00-\x1f]/.test(clean)) {
    res.status(400).json({ error: '无效的资源路径。' });
    return;
  }
  const ext = path.extname(clean).toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    res.status(403).json({ error: '不支持的资源类型。' });
    return;
  }
  try {
    const resolvedRoot = await realpath(root);
    const candidate = await realpath(path.join(resolvedRoot, clean));
    const rel = path.relative(resolvedRoot, candidate);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      res.status(403).json({ error: '越界路径。' });
      return;
    }
    const info = await stat(candidate);
    if (!info.isFile() || info.size > 32 * 1024 * 1024) {
      res.status(404).json({ error: '文件不存在。' });
      return;
    }
    res.set('Cache-Control', 'public, max-age=86400');
    res.set('Content-Type', MIME_BY_EXT[ext] ?? 'application/octet-stream');
    res.sendFile(candidate);
  } catch {
    res.status(404).json({ error: '找不到该 Live2D 资源文件。' });
  }
}
