import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { FileAccessPolicy } from './file-access.js';
import { projectFileRoots } from './project-file-roots.js';

describe('native Codex project authorization', () => {
  it('uses the actual ProjectInfo roots shape for both working directories and previews', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'relay-projects-'));
    try {
      const project = path.join(root, 'project'), privateDir = path.join(root, 'private');
      await fs.mkdir(project);
      const file = path.join(project, 'report.md');
      await fs.writeFile(file, 'synthetic report');
      const native = vi.fn(async () => ({ data: [{ id: 'project-one', name: 'Project', roots: [{ path: project }] }], nextCursor: null }));
      const roots = projectFileRoots(native);
      const policy = new FileAccessPolicy(roots, privateDir);
      expect(await roots()).toContain(project);
      await expect(policy.authorizeDirectory(project)).resolves.toBe(project);
      await expect(policy.authorize(file)).resolves.toBe(file);
      expect(native).toHaveBeenCalledTimes(1);
      expect(native).toHaveBeenCalledWith('project/list', { limit: 200 });
      await expect(policy.authorizeDirectory(root)).rejects.toThrow();
    } finally { await fs.rm(root, { recursive: true, force: true }); }
  });
});
