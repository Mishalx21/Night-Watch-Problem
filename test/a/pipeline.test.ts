import { describe, expect, it } from 'vitest';
import type { EvalContext, EvaluateFn, RuleResult } from '../../src/contracts.js';
import { createProcessEvent } from '../../src/pipeline.js';
import { createSessionStore } from '../../src/session.js';

const CUSTOMER = {
  id: 'C-1', segment: 'SALARIED', age_band: '26-35', avg_monthly_out: 30000,
  home_geo: 'Rajshahi', account_age_days: 1460, last_active_days: 1,
};
const tsOf = (seq: number, hour = 23) => `2026-12-10T${hour}:${String(seq).padStart(2, '0')}:00+06:00`;
const base = (seq: number, type: string, hour?: number) => ({
  session_id: 'S', seq, type, ts: tsOf(seq, hour), received_at: tsOf(seq, hour),
});
const ruleset = (decision = 'APPROVE', reason = 'NONE') => ({ version: 'R', default: { decision, reason }, rules: [] });
const start = (opts: { cap?: number; def?: string } = {}) => ({
  ...base(1, 'SESSION_START', 22),
  config: {
    night_start: tsOf(0, 22), night_end: '2026-12-11T04:00:00+06:00',
    hold_capacity_per_hour: opts.cap ?? 5, gap_timeout_ms: 300,
    accounts: [
      { account_id: 'A-1', customer_id: 'C-1', balance: 1000 },
      { account_id: 'A-2', customer_id: 'C-2', balance: 50 },
    ],
    rules: ruleset(opts.def ?? 'APPROVE'),
  },
});
const transfer = (seq: number, extra: Record<string, unknown> = {}) => ({
  ...base(seq, 'TRANSFER'), customer: CUSTOMER, account_id: 'A-1', amount: 100, rail: 'NPSB',
  device_id: 'D-1', geo: 'Dhaka', counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: null }, ...extra,
});
const internal = (seq: number, extra: Record<string, unknown> = {}) =>
  transfer(seq, { rail: 'INTERNAL', counterparty: { account_id: 'A-2', bank: 'BCB', name: 'N', first_seen: null }, ...extra });
const salary = (seq: number, amount = 500) => ({ ...base(seq, 'SALARY_CREDIT'), customer: CUSTOMER, account_id: 'A-1', amount, source: 'ACME' });
const verdict = (seq: number, ref: number, v: 'FRAUD' | 'LEGIT') => ({ ...base(seq, 'ANALYST_VERDICT'), ref_seq: ref, verdict: v });
const rulesUpdate = (seq: number, decision: string, reason = 'NONE') => ({ ...base(seq, 'RULES_UPDATE'), rules: ruleset(decision, reason) });

const ACK = { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] };

/** Fake evaluate: per-seq scripted results; otherwise the ruleset default (from the S0 stub compile). */
function harness() {
  const scripted = new Map<number, Partial<RuleResult>>();
  const calls: { seq: number; ctx: EvalContext; historySeqs: number[] }[] = [];
  const fake: EvaluateFn = (rs, ev, ctx) => {
    calls.push({ seq: ev.seq, ctx, historySeqs: ctx.history.map((e) => e.seq) });
    const def = (rs as any).def;
    return {
      decision: def.decision, reasonCodes: [def.reason], matchedRules: [], freeze: false, facts: {},
      ...scripted.get(ev.seq),
    };
  };
  const store = createSessionStore(createProcessEvent(fake));
  const send = async (b: Record<string, unknown>) => {
    const r = await store.handleEvent(b);
    return { status: r.status, ...(r.body as any) };
  };
  const bal = (acct: string) => store.sessions.get('S')!.accounts.get(acct)!.balance;
  return { send, scripted, calls, store, bal };
}

describe('non-money events', () => {
  it('every non-money type gets the exact ACK', async () => {
    const h = harness();
    expect(await h.send(start())).toEqual({ status: 200, ...ACK });
    expect(await h.send({ ...base(2, 'LOGIN'), customer: CUSTOMER, device_id: 'D', geo: 'G', success: true })).toEqual({ status: 200, ...ACK });
    expect(await h.send(rulesUpdate(3, 'HOLD'))).toEqual({ status: 200, ...ACK });
    expect(await h.send(verdict(4, 99, 'FRAUD'))).toEqual({ status: 200, ...ACK });
    expect(await h.send(base(5, 'SESSION_END'))).toEqual({ status: 200, ...ACK });
  });
});

describe('money pipeline (PS §10.2)', () => {
  it('step 1: money in → APPROVE NONE, credited, no rules, no facts', async () => {
    const h = harness();
    await h.send(start());
    const r = await h.send(salary(2));
    expect(r).toMatchObject({ status: 200, decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: 1500 });
    expect(r.facts).toBeUndefined();
    expect(typeof r.explanation).toBe('string');
    expect(h.calls).toHaveLength(0);
  });
  it('step 4: rules run on money out; balance_after = available after; facts echoed', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { facts: { 'f.out_count_10m': 0 } });
    const r = await h.send(transfer(2));
    expect(r).toMatchObject({ decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [], balance_after: 900, facts: { 'f.out_count_10m': 0 } });
    expect(h.calls[0]!.ctx.availableBalance).toBe(1000);       // balance BEFORE this event
  });
  it('step 2: frozen account → DECLINE ACCOUNT_FROZEN, no rules, balance unchanged (§13 #33)', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { decision: 'DECLINE', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-X'], freeze: true });
    const r2 = await h.send(transfer(2));
    expect(r2).toMatchObject({ decision: 'DECLINE', reason_codes: ['ACCOUNT_TAKEOVER'], matched_rules: ['R-X'], actions: [{ type: 'FREEZE', account_id: 'A-1' }], balance_after: 1000 });
    const r3 = await h.send(transfer(3));
    expect(r3).toMatchObject({ decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [], balance_after: 1000 });
    expect(r3.facts).toBeUndefined();
    expect(h.calls.map((c) => c.seq)).toEqual([2]);              // rules not evaluated for seq 3
  });
  it('money in to a frozen account is still credited (§13 #34)', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { decision: 'DECLINE', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-X'], freeze: true });
    await h.send(transfer(2));
    expect(await h.send(salary(3, 200))).toMatchObject({ decision: 'APPROVE', reason_codes: ['NONE'], balance_after: 1200 });
  });
  it('step 3: available < amount → INSUFFICIENT_FUNDS; available == amount passes (§13 #35)', async () => {
    const h = harness();
    await h.send(start());
    expect(await h.send(transfer(2, { amount: 1001 }))).toMatchObject({ decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [], balance_after: 1000 });
    expect(await h.send(transfer(3, { amount: 1000 }))).toMatchObject({ decision: 'APPROVE', balance_after: 0 });
    expect(h.calls.map((c) => c.seq)).toEqual([3]);
  });
  it('HOLD reserves the amount; DECLINE without freeze changes nothing', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-ATO-03'] });
    h.scripted.set(3, { decision: 'DECLINE', reasonCodes: ['MULE_ACTIVITY'], matchedRules: ['R-M'] });
    expect(await h.send(transfer(2))).toMatchObject({ decision: 'HOLD', reason_codes: ['ACCOUNT_TAKEOVER'], matched_rules: ['R-ATO-03'], balance_after: 900 });
    expect(await h.send(transfer(3))).toMatchObject({ decision: 'DECLINE', actions: [], balance_after: 900 });
    expect(h.store.sessions.get('S')!.accounts.get('A-1')!.frozen).toBe(false);
  });
  it('a default DECLINE (no matched rule) never freezes (§13 #32)', async () => {
    const h = harness();
    await h.send(start({ def: 'DECLINE' }));
    h.scripted.set(2, { freeze: true });                       // even if evaluate wrongly says freeze
    expect(await h.send(transfer(2))).toMatchObject({ decision: 'DECLINE', actions: [], balance_after: 1000 });
  });
});

describe('hold capacity (§10.3)', () => {
  it('N+1th HOLD in an hour → APPROVE HOLD_CAPACITY_EXCEEDED, debits, keeps matched_rules and facts (§13 #36)', async () => {
    const h = harness();
    await h.send(start({ cap: 1 }));
    const hold = { decision: 'HOLD' as const, reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-H'], facts: { 'f.x': 1 } };
    h.scripted.set(2, hold); h.scripted.set(3, hold);
    expect(await h.send(transfer(2))).toMatchObject({ decision: 'HOLD', balance_after: 900 });
    expect(await h.send(transfer(3))).toMatchObject({
      decision: 'APPROVE', reason_codes: ['HOLD_CAPACITY_EXCEEDED'], matched_rules: ['R-H'], facts: { 'f.x': 1 }, balance_after: 800,
    });
    expect(h.store.sessions.get('S')!.holds.has(3)).toBe(false);
  });
  it('a default HOLD uses capacity too (§13 #31)', async () => {
    const h = harness();
    await h.send(start({ cap: 1, def: 'HOLD' }));
    expect(await h.send(transfer(2))).toMatchObject({ decision: 'HOLD' });
    expect(await h.send(transfer(3))).toMatchObject({ decision: 'APPROVE', reason_codes: ['HOLD_CAPACITY_EXCEEDED'] });
  });
});

describe('INTERNAL transfers and verdicts', () => {
  it('approved INTERNAL credits the receiver at once (§13 #38)', async () => {
    const h = harness();
    await h.send(start());
    expect(await h.send(internal(2))).toMatchObject({ decision: 'APPROVE', balance_after: 900 });
    expect(h.bal('A-2')).toBe(150);
  });
  it('held INTERNAL → LEGIT credits the receiver then; repeat does nothing (§13 #39, #41)', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { decision: 'HOLD', reasonCodes: ['MULE_ACTIVITY'], matchedRules: ['R-H'] });
    await h.send(internal(2));
    expect(h.bal('A-2')).toBe(50);
    await h.send(verdict(3, 2, 'LEGIT'));
    await h.send(verdict(4, 2, 'LEGIT'));
    expect(h.bal('A-1')).toBe(900);
    expect(h.bal('A-2')).toBe(150);
  });
  it('HOLD → FRAUD releases the money; next event sees the restored balance (§13 #40)', async () => {
    const h = harness();
    await h.send(start());
    h.scripted.set(2, { decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-H'] });
    await h.send(transfer(2));
    await h.send(verdict(3, 2, 'FRAUD'));
    expect(await h.send(transfer(4, { amount: 1000 }))).toMatchObject({ decision: 'APPROVE', balance_after: 0 });
  });
  it('verdict on a future seq has no effect, even once that seq is processed (§13 #42)', async () => {
    const h = harness();
    await h.send(start());
    await h.send(verdict(2, 3, 'FRAUD'));
    h.scripted.set(3, { decision: 'HOLD', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-H'] });
    expect(await h.send(transfer(3))).toMatchObject({ decision: 'HOLD', balance_after: 900 });
    expect(h.store.sessions.get('S')!.holds.get(3)!.open).toBe(true);
    expect(h.store.sessions.get('S')!.confirmedFraudPayees.size).toBe(0);
  });
  it('FRAUD on an approved transfer → later transfers (any customer) see the payee as confirmed fraud (§13 #43, #44)', async () => {
    const h = harness();
    await h.send(start());
    await h.send(transfer(2));
    await h.send(verdict(3, 2, 'FRAUD'));
    await h.send(transfer(4, { customer: { ...CUSTOMER, id: 'C-2' }, account_id: 'A-2', amount: 10 }));
    expect([...h.calls.at(-1)!.ctx.confirmedFraudPayees]).toEqual(['X-9']);
  });
});

describe('history and rulesets', () => {
  it('evaluate sees every earlier processed event (any type, any decision), never the current one', async () => {
    const h = harness();
    await h.send(start());
    await h.send({ ...base(2, 'LOGIN'), customer: CUSTOMER, device_id: 'D', geo: 'G', success: false });
    await h.send(transfer(3, { amount: 5000 }));               // INSUFFICIENT_FUNDS, still history
    await h.send(salary(4));
    await h.send(transfer(5));
    expect(h.calls.map((c) => [c.seq, c.historySeqs])).toEqual([[5, [1, 2, 3, 4]]]);
  });
  it('an early-arriving RULES_UPDATE only applies from its own seq (D7, §13 #25)', async () => {
    const h = harness();
    await h.send(start());                                     // R-1 default APPROVE
    const p3 = h.send(rulesUpdate(3, 'HOLD', 'MULE_ACTIVITY'));// arrives first, waits for seq 2
    const p2 = h.send(transfer(2));
    expect(await p2).toMatchObject({ decision: 'APPROVE', reason_codes: ['NONE'] });   // still R-1
    expect(await p3).toMatchObject(ACK);
    expect(await h.send(transfer(4))).toMatchObject({ decision: 'HOLD', reason_codes: ['MULE_ACTIVITY'] });
  });
  it('a duplicate money event returns the first answer, even after the rules changed (§13 #20)', async () => {
    const h = harness();
    await h.send(start());
    const first = await h.send(transfer(2));
    await h.send(rulesUpdate(3, 'DECLINE', 'MULE_ACTIVITY'));
    expect(await h.send(transfer(2))).toEqual(first);
    expect(h.bal('A-1')).toBe(900);                            // charged once
  });
  it('evaluate throwing → the ruleset default, the night goes on', async () => {
    const store = createSessionStore(createProcessEvent(() => { throw new Error('bug in rules'); }));
    await store.handleEvent(start({ def: 'HOLD' }));
    const r = await store.handleEvent(transfer(2));
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ decision: 'HOLD', reason_codes: ['NONE'], balance_after: 900 });
  });
});

describe('concurrency', () => {
  it('a burst of 30 concurrent withdrawals never overdraws; declines appear in seq order', async () => {
    const h = harness();
    await h.send(start());
    const seqs = Array.from({ length: 30 }, (_, i) => i + 2);
    const shuffled = [...seqs].sort(() => Math.random() - 0.5);
    const res = await Promise.all(shuffled.map((q) => h.send(transfer(q, { amount: 70 }))));
    const bySeq = new Map(shuffled.map((q, i) => [q, res[i]!]));
    const decisions = seqs.map((q) => bySeq.get(q)!.reason_codes[0]);
    // 1000 / 70 = 14 approvals, then all INSUFFICIENT_FUNDS
    expect(decisions.slice(0, 14).every((d) => d === 'NONE')).toBe(true);
    expect(decisions.slice(14).every((d) => d === 'INSUFFICIENT_FUNDS')).toBe(true);
    expect(h.bal('A-1')).toBe(1000 - 14 * 70);
    expect(seqs.map((q) => bySeq.get(q)!.balance_after)).toEqual(seqs.map((_, i) => Math.max(1000 - 70 * Math.min(i + 1, 14), 20)));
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

describe('money pipeline', () => {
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
