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
  });
});
