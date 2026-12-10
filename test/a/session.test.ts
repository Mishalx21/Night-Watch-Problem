import { describe, expect, it } from 'vitest';
import { createSessionStore, type HttpResult, type ProcessFn } from '../../src/session.js';

const GAP = 300; // ms; the real nights use 1500, tests use less to stay fast

const CUSTOMER = {
  id: 'C-1', segment: 'SALARIED', age_band: '26-35', avg_monthly_out: 30000,
  home_geo: 'Rajshahi', account_age_days: 1460, last_active_days: 1,
};
const tsAt = (seq: number) => `2026-12-10T23:${String(seq).padStart(2, '0')}:00+06:00`;
const base = (sid: string, seq: number, type: string) => ({
  session_id: sid, seq, type, ts: tsAt(seq), received_at: tsAt(seq),
});
const start = (sid: string, gap = GAP) => ({
  ...base(sid, 1, 'SESSION_START'),
  config: {
    night_start: tsAt(0), night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: 5, gap_timeout_ms: gap,
    accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }, { account_id: 'A-2', customer_id: 'C-2', balance: 0 }],
    rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
  },
});
const login = (sid: string, seq: number, extra: Record<string, unknown> = {}) => ({
  ...base(sid, seq, 'LOGIN'), customer: CUSTOMER, device_id: 'D-1', geo: 'Dhaka', success: false, ...extra,
});
const transfer = (sid: string, seq: number, extra: Record<string, unknown> = {}) => ({
  ...base(sid, seq, 'TRANSFER'), customer: CUSTOMER, account_id: 'A-1', amount: 10, rail: 'NPSB',
  device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: null }, ...extra,
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A fake processEvent: 50 ms of async work, records processing order and counts. */
function harness(opts: { throwOn?: number } = {}) {
  const order: string[] = [];
  const count = new Map<string, number>();
  const fake: ProcessFn = async (s, slot) => {
    await sleep(50);
    const key = `${s.id}#${slot.seq}`;
    order.push(key);
    count.set(key, (count.get(key) ?? 0) + 1);
    if (slot.seq === opts.throwOn) throw new Error('boom');
    return { status: 200, body: { seq: slot.seq, sid: s.id } };
  };
  const store = createSessionStore(fake);
  const send = (b: Record<string, unknown>) => store.handleEvent(b);
  const timed = async (b: Record<string, unknown>) => {
    const t0 = Date.now();
    const r = await send(b);
    return { ...r, ms: Date.now() - t0 };
  };
  return { send, timed, order, count, store };
}
const seqsOf = (order: string[], sid: string) => order.filter((k) => k.startsWith(sid + '#')).map((k) => Number(k.split('#')[1]));

describe('session lookup and accounts', () => {
  it('event for an unknown session → 400 UNKNOWN_SESSION, no state (§13 #14)', async () => {
    const h = harness();
    expect(await h.send(login('S', 2))).toEqual({ status: 400, body: { error: 'UNKNOWN_SESSION' } });
    expect(h.store.sessions.size).toBe(0);
  });
  it('invalid SESSION_START does not create the session (§13 #17)', async () => {
    const h = harness();
    const bad = start('S') as any; delete bad.config.gap_timeout_ms;
    expect((await h.send(bad)).status).toBe(400);
    expect(h.store.sessions.size).toBe(0);
    expect((await h.send(login('S', 2))).body).toEqual({ error: 'UNKNOWN_SESSION' });
    expect((await h.send(start('S'))).status).toBe(200);
  });
  it('unknown account_id → 400 UNKNOWN_ACCOUNT (§13 #15)', async () => {
    const h = harness();
    await h.send(start('S'));
    expect((await h.send(transfer('S', 2, { account_id: 'A-999' }))).body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
    const sal = { ...base('S', 2, 'SALARY_CREDIT'), customer: CUSTOMER, account_id: 'A-999', amount: 5, source: 'X' };
    expect((await h.send(sal)).body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
  });
  it('INTERNAL transfer to an unknown A- account → UNKNOWN_ACCOUNT; external payee is not checked (§13 #16)', async () => {
    const h = harness();
    await h.send(start('S'));
    const cp = (id: string) => ({ account_id: id, bank: 'B', name: 'N', first_seen: null });
    expect((await h.send(transfer('S', 2, { rail: 'INTERNAL', counterparty: cp('A-999') }))).body).toEqual({ error: 'UNKNOWN_ACCOUNT' });
    expect((await h.send(transfer('S', 2, { rail: 'INTERNAL', counterparty: cp('A-2') }))).status).toBe(200);
    expect((await h.send(transfer('S', 3, { counterparty: cp('X-unknown') }))).status).toBe(200);
  });
});

describe('ordering', () => {
  it('out-of-order wave is processed in seq order', async () => {
    const h = harness();
    await h.send(start('S'));
    const r = await Promise.all([h.send(login('S', 4)), h.send(login('S', 3)), h.send(login('S', 2))]);
    expect(r.map((x) => (x.body as any).seq)).toEqual([4, 3, 2]);
    expect(seqsOf(h.order, 'S')).toEqual([1, 2, 3, 4]);
  });
  it('one lost event → given up after ~gap; late copy → 409 STALE_SEQ (§13 #22)', async () => {
    const h = harness();
    await h.send(start('S'));
    const r3 = await h.timed(login('S', 3));
    expect(r3.status).toBe(200);
    expect(r3.ms).toBeGreaterThanOrEqual(GAP - 20);
    expect(r3.ms).toBeLessThan(GAP + 250);
    expect(seqsOf(h.order, 'S')).toEqual([1, 3]);
    expect(await h.send(login('S', 2))).toEqual({ status: 409, body: { error: 'STALE_SEQ' } });
  });
  it('three lost in a row → ONE gap wait, all given up together (§13 #24)', async () => {
    const h = harness();
    await h.send(start('S'));
    const r5 = await h.timed(login('S', 5));
    expect(r5.ms).toBeLessThan(GAP + 250);         // not 3 × GAP
    for (const q of [2, 3, 4]) expect((await h.send(login('S', q))).body).toEqual({ error: 'STALE_SEQ' });
  });
  it('a stream of later arrivals does NOT restart the gap timer (§13 #55)', async () => {
    const h = harness();
    await h.send(start('S'));
    const p3 = h.timed(login('S', 3));
    await sleep(GAP * 0.5); const p4 = h.send(login('S', 4));
    await sleep(GAP * 0.4); const p5 = h.send(login('S', 5));
    const r3 = await p3;
    expect(r3.ms).toBeLessThan(GAP + 250);         // measured from the first arrival, not the last
    await Promise.all([p4, p5]);
    expect(seqsOf(h.order, 'S')).toEqual([1, 3, 4, 5]);
  });
  it('a hole filled in time is not given up', async () => {
    const h = harness();
    await h.send(start('S'));
    const p3 = h.send(login('S', 3));
    await sleep(GAP / 3);
    await h.send(login('S', 2));
    await p3;
    expect(seqsOf(h.order, 'S')).toEqual([1, 2, 3]);
    expect(h.store.sessions.get('S')!.givenUp.size).toBe(0);
  });
  it('an invalid event does not take its turn; the valid copy is processed (§13 #23)', async () => {
    const h = harness();
    await h.send(start('S'));
    expect((await h.send(login('S', 2, { success: 'no' }))).body).toEqual({ error: 'INVALID_FIELD' });
    expect((await h.send(login('S', 2))).status).toBe(200);
    expect(seqsOf(h.order, 'S')).toEqual([1, 2]);
  });
  it('an exception gives that seq a 500 and the night continues (§13 #54)', async () => {
    const h = harness({ throwOn: 2 });
    await h.send(start('S'));
    const [r2, r3] = await Promise.all([h.send(login('S', 2)), h.send(login('S', 3))]);
    expect(r2).toEqual({ status: 500, body: { error: 'INTERNAL' } });
    expect(r3.status).toBe(200);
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

  it('gives up a whole run of lost seqs in ONE wait', async () => {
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
  it('duplicate while pending → same answer, processed once (§13 #19)', async () => {
    const h = harness();
    await h.send(start('S'));
    const a = h.send(login('S', 3));
    const b = h.send(login('S', 3));
    await sleep(20);
    await h.send(login('S', 2));
    const [ra, rb] = await Promise.all([a, b]);
    expect(rb).toEqual(ra);
    expect(h.count.get('S#3')).toBe(1);
  });
  it('duplicate while processing → same answer, processed once', async () => {
    const h = harness();
    await h.send(start('S'));
    const a = h.send(login('S', 2));
    await sleep(20);                                // inside the 50 ms of processing
    expect(h.store.sessions.get('S')!.slots.get(2)!.state).toBe('processing');
    const rb = await h.send(login('S', 2));
    expect(rb).toEqual(await a);
    expect(h.count.get('S#2')).toBe(1);
  });
  it('duplicate after done → the stored first answer', async () => {
    const h = harness();
    await h.send(start('S'));
    const r1 = await h.send(login('S', 2));
    expect(await h.send(login('S', 2))).toEqual(r1);
    expect(h.count.get('S#2')).toBe(1);
  });
  it('duplicate with different received_at counts as the same payload (D3)', async () => {
    const h = harness();
    await h.send(start('S'));
    const r1 = await h.send(login('S', 2));
    expect(await h.send(login('S', 2, { received_at: '2026-12-10T23:59:00+06:00' }))).toEqual(r1);
  });
  it('same payload with different key order is a duplicate, not a mismatch', async () => {
    const h = harness();
    await h.send(start('S'));
    const ev = login('S', 2);
    const r1 = await h.send(ev);
    const reordered = Object.fromEntries(Object.entries(ev).reverse());
    expect(await h.send(reordered)).toEqual(r1);
  });
  it('different payload → 409 PAYLOAD_MISMATCH, even while the first is still pending (§13 #21)', async () => {
    const h = harness();
    await h.send(start('S'));
    const first = h.send(login('S', 3));            // pending: seq 2 missing
    const t0 = Date.now();
    expect(await h.send(login('S', 3, { geo: 'Khulna' }))).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    expect(Date.now() - t0).toBeLessThan(30);       // answered immediately, not after the gap
    await first;
  });
  it('duplicate SESSION_START: same → same ACK; different → 409 (§13 #18)', async () => {
    const h = harness();
    const r1 = await h.send(start('S'));
    expect(await h.send(start('S'))).toEqual(r1);
    expect(await h.send(start('S', 999))).toEqual({ status: 409, body: { error: 'PAYLOAD_MISMATCH' } });
    expect(h.count.get('S#1')).toBe(1);
  });
});

describe('isolation', () => {
  it('two sessions with the same seqs run independently, in parallel', async () => {
    const h = harness();
    await Promise.all([h.send(start('S-A')), h.send(start('S-B'))]);
    const t0 = Date.now();
    const rs: HttpResult[] = await Promise.all([
      h.send(login('S-A', 3)), h.send(login('S-B', 2)), h.send(login('S-A', 2)), h.send(login('S-B', 3)),
    ]);
    expect(Date.now() - t0).toBeLessThan(GAP);      // nobody waited for a gap
    expect(rs.map((r) => (r.body as any).sid)).toEqual(['S-A', 'S-B', 'S-A', 'S-B']);
    expect(seqsOf(h.order, 'S-A')).toEqual([1, 2, 3]);
    expect(seqsOf(h.order, 'S-B')).toEqual([1, 2, 3]);
  });
  it('a lost event in one session does not delay another', async () => {
    const h = harness();
    await Promise.all([h.send(start('S-A')), h.send(start('S-B'))]);
    const slow = h.timed(login('S-A', 3));          // S-A waits for its gap
    const fast = await h.timed(login('S-B', 2));
    expect(fast.ms).toBeLessThan(GAP / 2);
    await slow;
  it('same payload while pending, processing and done → the first answer, processed once', async () => {
    await handleEvent(start());
    const pending = handleEvent(ev(3));                       // waits for 2
    const dupPending = handleEvent(ev(3, 'S', { received_at: '2026-12-10T23:09:00+06:00' })); // received_at is ignored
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
