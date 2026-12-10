import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import { createApp } from '../../src/server.js';

let server: Server;
let url = '';
beforeAll(async () => {
  server = createApp().listen(0);
  await new Promise((r) => server.once('listening', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => new Promise((r) => server.close(r)));

const post = (body: BodyInit | null, headers: Record<string, string> = { 'content-type': 'application/json' }) =>
  fetch(`${url}/decide`, { method: 'POST', body, headers });

describe('HTTP layer', () => {
  it('GET /health → 200 {"status":"ok"}', async () => {
    const r = await fetch(`${url}/health`);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ status: 'ok' });
  });

  it.each([['""', ''], ['abc', 'abc'], ['5', '5'], ['[]', '[]'], ['null', 'null'], ['"x"', '"x"'], ['BOM', '﻿{}']])(
    'body %s → 400 MALFORMED_JSON', async (_n, body) => {
      const r = await post(body);
      expect(r.status).toBe(400);
      expect(r.headers.get('content-type')).toMatch(/json/);
      expect(await r.json()).toEqual({ error: 'MALFORMED_JSON' });
    });

  it('no Content-Type header still parses', async () => {
    const r = await post(JSON.stringify({ session_id: 'nope', seq: 2, type: 'SESSION_END', ts: '2026-12-10T23:00:00+06:00', received_at: '2026-12-10T23:00:00+06:00' }), {});
    expect(await r.json()).toEqual({ error: 'UNKNOWN_SESSION' });
  });

  it('text/plain content type still parses', async () => {
    const r = await post('{}', { 'content-type': 'text/plain' });
    expect(await r.json()).toEqual({ error: 'MISSING_FIELD' });
  });

  it('body over 1 MB → 400 MALFORMED_JSON as JSON, not HTML', async () => {
    const r = await post(JSON.stringify({ pad: 'x'.repeat(1_100_000) }));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'MALFORMED_JSON' });
  });

  it('unknown route → JSON 404', async () => {
    const r = await fetch(`${url}/nope`);
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: 'NOT_FOUND' });
  });
});
