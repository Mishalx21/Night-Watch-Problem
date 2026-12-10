import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { SessionStore } from '../../src/session.js';
import type { Resp, Session, Slot } from '../../src/state.js';

const GAP = 150; // ms; the real nights use 1500
let order: number[] = [];
let calls = 0;
let failOn: number | null = null;
let store: SessionStore;
const handleEvent = (body: Record<string, any>) => store.handleEvent(body);

beforeEach(() => {
  order = []; calls = 0; failOn = null;
  store = new SessionStore(async (_s: Session, slot: Slot): Promise<Resp> => {
    calls++;
    await new Promise((r) => setTimeout(r, 50));       // simulate work, so "processing" state is observable
    if (slot.seq === failOn) throw new Error('boom');
    order.push(slot.seq);
    return { status: 200, body: { seq: slot.seq } };
  });
});
afterEach(() => store.close());

const cust = { id: 'C-1', segment: 'SALARIED', age_band: '26-35', account_age_days: 1, last_active_days: 1, avg_monthly_out: 1, home_geo: 'Dhaka' };
const ts = (seq: number) => `2026-12-10T23:${String(seq).padStart(2, '0')}:00+06:00`;
const start = (sid = 'S') => ({
  session_id: sid, seq: 1, type: 'SESSION_START', ts: ts(1), received_at: ts(1),
  config: {
    night_start: ts(0), night_end: ts(59), hold_capacity_per_hour: 5, gap_timeout_ms: GAP,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }],
    rules: { version: 'R', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
  },
});
const ev = (seq: number, sid = 'S', extra: Record<string, unknown> = {}) =>
  ({ session_id: sid, seq, type: 'SIM_SWAP', ts: ts(seq), received_at: ts(seq), customer: cust, ...extra });
const since = (t0: number) => Date.now() - t0;

describe('ordering', () => {
  it('processes an out-of-order wave in seq order', async () => {
    await handleEvent(start());
    const r = await Promise.all([handleEvent(ev(4)), handleEvent(ev(3)), handleEvent(ev(2))]);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(r.map((x) => (x.body as any).seq)).toEqual([4, 3, 2]);
  });

  it('gives up a lost seq after the gap timeout, then STALE_SEQ for its late copy', async () => {
    await handleEvent(start());
    const t0 = Date.now();
    const r3 = await handleEvent(ev(3));
    expect(r3.status).toBe(200);
    expect(since(t0)).toBeGreaterThanOrEqual(GAP - 5);
    expect(order).toEqual([1, 3]);
    expect(await handleEvent(ev(2))).toEqual({ status: 409, body: { error: 'STALE_SEQ' } });
  });

  it('gives up a whole run of lost seqs in ONE wait (D5)', async () => {
    await handleEvent(start());
    const t0 = Date.now();
    await handleEvent(ev(5));                                  // 2, 3, 4 lost
    expect(since(t0)).toBeLessThan(GAP * 2);
    expect(order).toEqual([1, 5]);
    for (const q of [2, 3, 4]) expect((await handleEvent(ev(q))).status).toBe(409);
  });

  it('later arrivals do NOT restart the gap timer', async () => {
    await handleEvent(start());
    const t0 = Date.now();
    const p = handleEvent(ev(3));                              // hole at 2
    await new Promise((r) => setTimeout(r, GAP * 0.6));
    const q = handleEvent(ev(4));
    await p;
    expect(since(t0)).toBeLessThan(GAP * 1.5);                // a reset would give >= 1.6 × GAP
    await q;
    expect(order).toEqual([1, 3, 4]);
  });

  it('a missing seq that arrives in time fills the hole', async () => {
    await handleEvent(start());
    const p3 = handleEvent(ev(3));
    await new Promise((r) => setTimeout(r, GAP / 3));
    await handleEvent(ev(2));
    await p3;
    expect(order).toEqual([1, 2, 3]);
  });

  it('an exception gives that seq a 500 and the night goes on', async () => {
    await handleEvent(start());
    failOn = 2;
    const [r2, r3] = await Promise.all([handleEvent(ev(2)), handleEvent(ev(3))]);
    expect(r2).toEqual({ status: 500, body: { error: 'INTERNAL' } });
    expect(r3.status).toBe(200);
    expect((await handleEvent(ev(2))).status).toBe(500);       // a duplicate repeats the stored answer
  });
});

describe('duplicates', () => {
  it('same payload while pending, processing and done → the first answer, processed once', async () => {
    await handleEvent(start());
    const pending = handleEvent(ev(3));                       // waits for 2
    const dupPending = handleEvent(ev(3, 'S', { received_at: '2026-12-10T23:09:00+06:00' })); // D3: received_at ignored
    const p2 = handleEvent(ev(2));
    await new Promise((r) => setTimeout(r, 10));              // 2 is now processing
    const dupProcessing = handleEvent(ev(2));
    const all = await Promise.all([pending, dupPending, p2, dupProcessing]);
    const dupDone = await handleEvent(ev(2));
    expect(all[0]).toBe(all[1]);
    expect(all[2]).toBe(all[3]);
    expect(dupDone).toBe(all[2]);
    expect(calls).toBe(3);                                    // 1, 2, 3: never twice
  });

  it('different payload → 409 PAYLOAD_MISMATCH, immediately, even while pending', async () => {
    await handleEvent(start());
    void handleEvent(ev(3));
    const t0 = Date.now();
    const r = await handleEvent(ev(3, 'S', { customer: { ...cust, home_geo: 'Rajshahi' } }));
    expect(r).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    expect(since(t0)).toBeLessThan(20);
  });

  it('key order does not matter', async () => {
    await handleEvent(start());
    const a = ev(2);
    const b = Object.fromEntries(Object.entries(a).reverse());
    const [ra, rb] = await Promise.all([handleEvent(a), handleEvent(b)]);
    expect(ra).toBe(rb);
  });

  it('duplicate SESSION_START: same → stored ACK, different → 409', async () => {
    const r1 = await handleEvent(start());
    expect(await handleEvent(start())).toBe(r1);
    const other = start(); other.config.hold_capacity_per_hour = 9;
    expect((await handleEvent(other)).status).toBe(409);
  });
});

describe('sessions and validation', () => {
  it('unknown session → 400 UNKNOWN_SESSION, no state', async () => {
    expect(await handleEvent(ev(2, 'NOPE'))).toEqual({ status: 400, body: { error: 'UNKNOWN_SESSION' } });
  });

  it('an invalid SESSION_START does not create the session', async () => {
    const bad: any = start(); delete bad.config;
    expect((await handleEvent(bad)).status).toBe(400);
    expect((await handleEvent(ev(2))).body).toEqual({ error: 'UNKNOWN_SESSION' });
  });

  it('a 400 does not take the seq; the valid copy is processed later', async () => {
    await handleEvent(start());
    expect((await handleEvent({ ...ev(2), customer: 'x' })).status).toBe(400);
    expect((await handleEvent(ev(2))).status).toBe(200);
    expect(order).toEqual([1, 2]);
  });

  it('UNKNOWN_ACCOUNT for a money event and for an INTERNAL payee', async () => {
    await handleEvent(start());
    const money = { session_id: 'S', seq: 2, type: 'SALARY_CREDIT', ts: ts(2), received_at: ts(2), customer: cust, amount: 5, source: 'X' };
    expect((await handleEvent({ ...money, account_id: 'A-9' })).body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
    const tr = {
      session_id: 'S', seq: 2, type: 'TRANSFER', ts: ts(2), received_at: ts(2), customer: cust, account_id: 'A-1',
      amount: 5, rail: 'INTERNAL', device_id: 'D', geo: 'G', counterparty: { account_id: 'A-9', bank: 'B', name: 'N', first_seen: null },
    };
    expect((await handleEvent(tr)).body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
    expect((await handleEvent({ ...tr, rail: 'NPSB', counterparty: { ...tr.counterparty, account_id: 'X-9' } })).status).toBe(200);
  });

  it('sessions are isolated', async () => {
    await Promise.all([handleEvent(start('S1')), handleEvent(start('S2'))]);
    const r = await handleEvent(ev(3, 'S1'));                  // S1 waits for its own gap
    const t0 = Date.now();
    expect((await handleEvent(ev(2, 'S2'))).status).toBe(200); // S2 is unaffected
    expect(since(t0)).toBeLessThan(GAP);
    expect(r.status).toBe(200);
  });
});
