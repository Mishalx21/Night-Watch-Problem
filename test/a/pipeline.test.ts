import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RuleResult } from '../../src/contracts.js';

// Programmable rules engine: the next money-out events get these results, in order.
const queue: Partial<RuleResult>[] = [];
const seenCtx: any[] = [];
vi.mock('../../src/rules/index.js', () => ({
  compileRuleset: async (rs: any) => ({ def: rs.default }),
  evaluate: (rs: any, _ev: any, ctx: any): RuleResult => {
    seenCtx.push({ ...ctx, history: [...ctx.history] });
    const next = queue.shift() ?? {};
    return {
      decision: rs.def.decision, reasonCodes: [rs.def.reason], matchedRules: [], freeze: false, facts: {}, ...next,
    } as RuleResult;
  },
}));

const { SessionStore } = await import('../../src/session.js');
const { processEvent } = await import('../../src/pipeline.js');
let store = new SessionStore(processEvent);
/** A fresh store: forgets every night, like a restarted process. */
const resetStore = () => { store.close(); store = new SessionStore(processEvent); };

const cust = { id: 'C-1', segment: 'SALARIED', age_band: '26-35', account_age_days: 1, last_active_days: 1, avg_monthly_out: 1, home_geo: 'Dhaka' };
let seq = 1;
let minute = 0;
const nextTs = () => { const m = minute++; return `2026-12-10T${String(22 + Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}:00+06:00`; };
const base = (type: string, extra: Record<string, unknown>) => { const ts = nextTs(); return { session_id: 'S', seq: ++seq, type, ts, received_at: ts, ...extra }; };
const send = async (e: any) => (await store.handleEvent(e)).body as any;

const transfer = (amount: number, extra: Record<string, unknown> = {}) => base('TRANSFER', {
  customer: cust, account_id: 'A-1', amount, rail: 'NPSB', device_id: 'D', geo: 'Dhaka',
  counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: null }, ...extra,
});
const internal = (amount: number) => transfer(amount, { rail: 'INTERNAL', counterparty: { account_id: 'A-2', bank: 'BCB', name: 'N', first_seen: null } });
const salary = (amount: number, account_id = 'A-1') => base('SALARY_CREDIT', { customer: cust, account_id, amount, source: 'ACME' });
const verdict = (ref_seq: number, v: string) => base('ANALYST_VERDICT', { ref_seq, verdict: v });
const login = () => base('LOGIN', { customer: cust, device_id: 'D', geo: 'Dhaka', success: false });

async function startNight(capacity = 5, def = { decision: 'APPROVE', reason: 'NONE' }) {
  seq = 1; minute = 0;
  return send({
    session_id: 'S', seq: 1, type: 'SESSION_START', ts: nextTs(), received_at: '2026-12-10T22:00:00+06:00',
    config: {
      night_start: '2026-12-10T22:00:00+06:00', night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: capacity, gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-1', customer_id: 'C-1', balance: 1000 }, { account_id: 'A-2', customer_id: 'C-2', balance: 0 }],
      rules: { version: 'R', default: def, rules: [] },
    },
  });
}

beforeEach(() => { resetStore(); queue.length = 0; seenCtx.length = 0; });

const ACK = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

describe('non-money events', () => {
  it('SESSION_START, LOGIN, RULES_UPDATE, verdicts and SESSION_END get the plain ACK', async () => {
    expect(await startNight()).toEqual(ACK);
    expect(await send(login())).toEqual(ACK);
    expect(await send(base('RULES_UPDATE', { rules: { version: 'R2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] } }))).toEqual(ACK);
    expect(await send(verdict(2, 'FRAUD'))).toEqual(ACK);
    expect(await send(base('SESSION_END', {}))).toEqual(ACK);
  });
});

describe('money pipeline (PS §10.2)', () => {
  it('approve debits; money in credits; balance_after and explanation are set', async () => {
    await startNight();
    const a = await send(transfer(300));
    expect(a).toMatchObject({ decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: 700, facts: {} });
    expect(typeof a.explanation).toBe('string');
    expect(await send(salary(50))).toMatchObject({ decision: 'APPROVE', reason_codes: ['NONE'], balance_after: 750 });
  });

  it('insufficient funds declines without rules; equal amount passes', async () => {
    await startNight();
    expect(await send(transfer(1001))).toMatchObject({ decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [], balance_after: 1000 });
    expect((await send(transfer(1000))).decision).toBe('APPROVE');
    expect(seenCtx).toHaveLength(1);                                    // rules ran only for the second
  });

  it('HOLD reserves; FRAUD releases; repeated verdict changes nothing', async () => {
    await startNight();
    queue.push({ decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-1'] });
    const t = transfer(400);
    expect(await send(t)).toMatchObject({ decision: 'HOLD', balance_after: 600 });
    await send(verdict(t.seq, 'FRAUD'));
    await send(verdict(t.seq, 'FRAUD'));
    expect((await send(salary(1))).balance_after).toBe(1001);
  });

  it('HOLD then LEGIT captures the debit', async () => {
    await startNight();
    queue.push({ decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'] });
    const t = transfer(400);
    await send(t);
    await send(verdict(t.seq, 'LEGIT'));
    expect((await send(salary(1))).balance_after).toBe(601);
  });

  it('hold capacity: the extra HOLD becomes APPROVE HOLD_CAPACITY_EXCEEDED, keeps matched_rules and facts, debits', async () => {
    await startNight(1);
    queue.push({ decision: 'HOLD', reasonCodes: ['MULE_ACTIVITY'], matchedRules: ['R-1'] });
    queue.push({ decision: 'HOLD', reasonCodes: ['MULE_ACTIVITY'], matchedRules: ['R-1'], facts: { 'f.x': 1 } });
    expect((await send(transfer(100))).decision).toBe('HOLD');
    expect(await send(transfer(100))).toMatchObject({
      decision: 'APPROVE', reason_codes: ['HOLD_CAPACITY_EXCEEDED'], matched_rules: ['R-1'], facts: { 'f.x': 1 }, balance_after: 800,
    });
  });

  it('capacity is per Dhaka hour (date included) and a default HOLD uses it; capacity 0 holds nothing', async () => {
    await startNight(1, { decision: 'HOLD', reason: 'NONE' });
    expect((await send(transfer(10))).decision).toBe('HOLD');            // 22:xx
    expect((await send(transfer(10))).decision).toBe('APPROVE');
    minute = 60;                                                          // 23:00, a new hour
    expect((await send(transfer(10))).decision).toBe('HOLD');
    resetStore();
    await startNight(0, { decision: 'HOLD', reason: 'NONE' });
    expect((await send(transfer(10))).reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
  });

  it('a resolved hold does not refund capacity', async () => {
    await startNight(1);
    queue.push({ decision: 'HOLD' }, { decision: 'HOLD' });
    const t = transfer(10);
    await send(t);
    await send(verdict(t.seq, 'FRAUD'));
    expect((await send(transfer(10))).reason_codes).toEqual(['HOLD_CAPACITY_EXCEEDED']);
  });

  it('DECLINE with freeze → FREEZE action; later money-out declined ACCOUNT_FROZEN; money-in still credited', async () => {
    await startNight();
    queue.push({ decision: 'DECLINE', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-ATO'], freeze: true });
    expect(await send(transfer(100))).toMatchObject({
      decision: 'DECLINE', actions: [{ type: 'FREEZE', account_id: 'A-1' }], balance_after: 1000,
    });
    expect(await send(transfer(1))).toMatchObject({ decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [] });
    expect(await send(salary(5))).toMatchObject({ decision: 'APPROVE', balance_after: 1005 });
    expect(seenCtx).toHaveLength(1);
  });

  it('DECLINE without freeze does not freeze', async () => {
    await startNight();
    queue.push({ decision: 'DECLINE', reasonCodes: ['CARD_TESTING'], freeze: false });
    expect((await send(transfer(100))).actions).toEqual([]);
    expect((await send(transfer(100))).decision).toBe('APPROVE');
  });

  it('INTERNAL: approve credits the receiver at once; hold credits it only on LEGIT', async () => {
    await startNight();
    await send(internal(100));
    expect((await send(salary(0 + 1, 'A-2'))).balance_after).toBe(101);
    queue.push({ decision: 'HOLD' });
    const h = internal(50);
    await send(h);
    expect((await send(salary(1, 'A-2'))).balance_after).toBe(102);
    await send(verdict(h.seq, 'LEGIT'));
    expect((await send(salary(1, 'A-2'))).balance_after).toBe(153);
  });

  it('FRAUD verdict on an APPROVED transfer marks the payee; non-HOLD / future refs move no money', async () => {
    await startNight();
    const t = transfer(100);
    await send(t);
    await send(verdict(t.seq, 'FRAUD'));
    await send(verdict(9999, 'FRAUD'));
    await send(transfer(1));
    expect([...seenCtx.at(-1).confirmedFraudPayees]).toEqual(['X-9']);
    expect((await send(salary(1))).balance_after).toBe(900);
  });

  it('evaluate gets history before this event and the available balance before it', async () => {
    await startNight();
    await send(login());
    await send(transfer(100));
    const ctx = seenCtx[0];
    expect(ctx.availableBalance).toBe(1000);
    expect(ctx.history.map((e: any) => e.type)).toEqual(['SESSION_START', 'LOGIN']);
  });

  it('a burst of 30 concurrent withdrawals never overdraws', async () => {
    await startNight();
    const evs = Array.from({ length: 30 }, () => transfer(100));
    const res = await Promise.all([...evs].reverse().map((e) => send(e)));
    const approved = res.filter((r) => r.decision === 'APPROVE').length;
    expect(approved).toBe(10);
    expect(res.filter((r) => r.reason_codes[0] === 'INSUFFICIENT_FUNDS')).toHaveLength(20);
    expect((await send(salary(1))).balance_after).toBe(1);
  });
});
