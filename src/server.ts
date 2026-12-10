// OWNER: member A. HTTP layer (PS §5, §8.4; plan §1). Run as ONE process: state lives in memory.
import express, { type NextFunction, type Request, type Response } from 'express';
import { pathToFileURL } from 'node:url';
import { processEvent } from './pipeline.js';
import { handleEvent, setProcessor } from './session.js';
import { isPlainObject } from './util.js';

const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

export function createApp(): express.Express {
  setProcessor(processEvent);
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
      const out = await handleEvent(body);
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

process.on('unhandledRejection', (e) => log('unhandledRejection', e));
process.on('uncaughtException', (e) => log('uncaughtException', e));

// Start only when run directly (node dist/server.js / tsx src/server.ts), not when imported by tests.
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const port = Number(process.env.PORT) || 3000;
  const server = createApp().listen(port, () => log(`Night Watch listening on :${port}`));
  server.keepAliveTimeout = 65_000;                 // longer than typical proxy idle timeouts
  server.headersTimeout = 66_000;
}
