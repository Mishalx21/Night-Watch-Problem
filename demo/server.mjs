// Demo UI server (for the explanation video only; not part of the deployed service).
// Serves demo/index.html and forwards its requests to the chosen Night Watch service, because a browser page
// cannot call the service directly (it sends no CORS headers).
//   node demo/server.mjs            → http://localhost:4000
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.DEMO_PORT) || 4000;

const readBody = (req) => new Promise((resolve) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => resolve(Buffer.concat(chunks)));
});

function targetOf(url) {
  const t = url.searchParams.get('target') || 'http://localhost:3000';
  if (!/^https?:\/\/[^\s]+$/.test(t)) throw new Error('bad target');
  return t.replace(/\/+$/, '');
}

http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);
  try {
    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(fs.readFileSync(path.join(here, 'index.html')));
    }
    if (req.method === 'GET' && url.pathname === '/night0.json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(fs.readFileSync(path.join(here, '..', 'Night_Watch_Night_0.json')));
    }
    if (url.pathname === '/api/health' || url.pathname === '/api/decide') {
      const target = targetOf(url) + (url.pathname === '/api/health' ? '/health' : '/decide');
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const t0 = Date.now();
      const r = await fetch(target, {
        method: req.method,
        headers: body ? { 'content-type': 'application/json' } : {},
        body,
        signal: AbortSignal.timeout(15000),
      });
      const text = await r.text();
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ status: r.status, ms: Date.now() - t0, body: text }));
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{"error":"NOT_FOUND"}');
  } catch (e) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 0, ms: 0, body: JSON.stringify({ error: 'DEMO_PROXY: ' + e.message }) }));
  }
}).listen(PORT, () => console.log(`Night Watch demo UI: http://localhost:${PORT}`));
