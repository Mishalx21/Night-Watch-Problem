// Member A — HTTP layer (plan §1). One process, all state in memory.
import express, { type NextFunction, type Request, type Response } from 'express';
import { pathToFileURL } from 'node:url';
import { processEvent } from './pipeline.js';
import { createSessionStore, type HttpResult } from './session.js';

export type EventHandler = (body: Record<string, unknown>) => Promise<HttpResult>;

const log = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);

// Local dev: read .env (LLM_API_KEY). On the host the variable is set in its settings and .env doesn't exist.
try { process.loadEnvFile(); } catch { /* no .env file: fine */ }

export function createApp(handleEvent: EventHandler = createSessionStore(processEvent).handleEvent) {
  const app = express();
  app.disable('x-powered-by');

  // Raw bytes for EVERY content type (including none). express.text would strip a UTF-8 BOM (plan §1).
  app.use(express.raw({ type: () => true, limit: '1mb' }));

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok' });
  });
// HTTP layer: builds the Express app; src/main.ts starts it.
// Run as one process: all state lives in memory.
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
      return res.status(400).json({ error: 'MALFORMED_JSON' });
    }
    if (body === null || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'MALFORMED_JSON' });
    }
    try {
      const out = await handleEvent(body as Record<string, unknown>);
      return res.status(out.status).json(out.body);
    } catch (e) {
      log('handleEvent threw', e);
      return res.status(500).json({ error: 'INTERNAL' });
    }
  });

  // Unknown route → JSON 404 (never HTML).
  app.use((_req: Request, res: Response) => {
    res.status(404).json({ error: 'NOT_FOUND' });
  });

  // Error handler LAST: body-parser errors (413 too large, bad charset, aborted body) → JSON 400.
  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    log('request error', (err as Error)?.message ?? err);
    if (res.headersSent) return;
    res.status(400).json({ error: 'MALFORMED_JSON' });
  });

  return app;
}

// One bad event must never kill every session.
process.on('unhandledRejection', (e) => log('unhandledRejection', e));
process.on('uncaughtException', (e) => log('uncaughtException', e));

// Start listening only when run directly (tsx src/server.ts / node dist/server.js), not when imported by tests.
const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const port = Number(process.env.PORT) || 3000;
  createApp().listen(port, () => log(`Night Watch listening on :${port}`));
}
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
