// OWNER: member A. HTTP layer (PS §5, §8.4; plan §1): builds the Express app, never listens.
// The process entry point is src/main.ts. Run as ONE process: state lives in memory.
import express, { type NextFunction, type Request, type Response } from 'express';
import { processEvent } from './pipeline.js';
import { SessionStore } from './session.js';
import { isPlainObject } from './util.js';

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

/** The app serves one store of nights; pass one in to inspect or reset it (tests). */
export function createApp(store: SessionStore = new SessionStore(processEvent)): express.Express {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');

  // Raw bytes for EVERY content type (including none). express.json() would send its own errors,
  // and express.text() silently strips a UTF-8 BOM.
  app.use(express.raw({ type: () => true, limit: '1mb' }));

  app.get('/health', (_req, res) => { res.json({ status: 'ok' }); });

  app.post('/decide', async (req: Request, res: Response) => {
    let body: unknown;
    try {
      body = JSON.parse(Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
    } catch {
      res.status(400).json({ error: 'MALFORMED_JSON' });
      return;
    }
    if (!isPlainObject(body)) {
      res.status(400).json({ error: 'MALFORMED_JSON' });
      return;
    }
    try {
      const out = await store.handleEvent(body);
      res.status(out.status).json(out.body);
    } catch (e) {
      log('handleEvent failed', e);
      res.status(500).json({ error: 'INTERNAL' });
    }
  });

  app.use((_req: Request, res: Response) => { res.status(404).json({ error: 'NOT_FOUND' }); });

  // Body-parser errors (too large, bad charset, aborted): never send HTML.
  app.use((err: any, _req: Request, res: Response, _next: NextFunction) => {
    log('request error', err?.type ?? err?.message ?? err);
    if (res.headersSent) return;
    res.status(400).json({ error: 'MALFORMED_JSON' });
  });
  return app;
}
