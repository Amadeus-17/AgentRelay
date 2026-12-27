import { Router, type RequestHandler } from 'express';
import { readCompleteCatalog } from '../shared/catalog.js';
import type { MetadataReader } from './bootstrap.js';

export function metadataRouter(requireAuth: RequestHandler, reader: MetadataReader): Router {
  const router = Router();
  router.get('/', requireAuth, async (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    const kind = req.query.kind;
    if (kind !== 'projects' && kind !== 'models') {
      res.status(400).json({ error: 'kind must be projects or models.' });
      return;
    }
    try {
      if (req.query.fresh === '1') reader.clear(kind === 'models' ? 'model/list' : 'project/list');
      res.json(kind === 'models'
        ? { ...await reader.models(), turnSpeedControl: true }
        : await readCompleteCatalog(reader.read, 'projects'));
    } catch (error) { next(error); }
  });
  return router;
}
