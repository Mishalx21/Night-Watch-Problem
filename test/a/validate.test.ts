import { describe, expect, it } from 'vitest';
import { validate, TYPE_FIELDS, EVENT_TYPES } from '../../src/validate.js';

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v));

const CUSTOMER = {
  id: 'C-113', segment: 'SALARIED', age_band: '26-35', avg_monthly_out: 30000,
  home_geo: 'Rajshahi', account_age_days: 1460, last_active_days: 1,
};
const env = (type: string, seq = 2) => ({
  session_id: 'S-014', seq, type, ts: '2026-12-10T23:20:00+06:00', received_at: '2026-12-10T23:20:03+06:00',
});

/** One valid example per event type. */
const VALID: Record<string, Record<string, unknown>> = {
  ANALYST_VERDICT: { ...env('ANALYST_VERDICT'), ref_seq: 6, verdict: 'FRAUD' },
  BENEFICIARY_ADD: { ...env('BENEFICIARY_ADD'), customer: CUSTOMER, beneficiary: { account_id: 'X-771', bank: 'Eastern Bank', name: 'Rakib' } },
  BILL_PAY: { ...env('BILL_PAY'), customer: CUSTOMER, account_id: 'A-113', amount: 1200, biller_category: 'ELECTRICITY' },
  CARD_TXN: {
    ...env('CARD_TXN'), customer: CUSTOMER, account_id: 'A-113', amount: 99, card_id: 'K-1',
    merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS',
  },
  DEVICE_CHANGE: { ...env('DEVICE_CHANGE'), customer: CUSTOMER, old_device_id: 'D-1', new_device_id: 'D-2' },
  LOGIN: { ...env('LOGIN'), customer: CUSTOMER, device_id: 'D-ff02', geo: 'Dhaka', success: false },
  MFS_CASHOUT: { ...env('MFS_CASHOUT'), customer: CUSTOMER, account_id: 'A-113', amount: 5000, agent_id: 'AG-1', geo: 'Dhaka', memo: 'cash' },
  PASSWORD_RESET: { ...env('PASSWORD_RESET'), customer: CUSTOMER, device_id: 'D-1', method: 'SMS_OTP' },
  REMITTANCE_IN: { ...env('REMITTANCE_IN'), customer: CUSTOMER, account_id: 'A-113', amount: 50000, source_country: 'MY' },
  RULES_UPDATE: { ...env('RULES_UPDATE'), rules: { version: 'R-2', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] } },
  SALARY_CREDIT: { ...env('SALARY_CREDIT'), customer: CUSTOMER, account_id: 'A-113', amount: 60000, source: 'ACME' },
  SESSION_END: { ...env('SESSION_END') },
  SESSION_START: {
    ...env('SESSION_START', 1),
    config: {
      night_start: '2026-12-10T22:30:00+06:00', night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: 5, gap_timeout_ms: 1500,
      accounts: [{ account_id: 'A-113', customer_id: 'C-113', balance: 80000 }],
      rules: { version: 'R-1', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    },
  },
  SIM_SWAP: { ...env('SIM_SWAP'), customer: CUSTOMER },
  TRANSFER: {
    ...env('TRANSFER'), customer: CUSTOMER, account_id: 'A-113', amount: 15000, rail: 'NPSB',
    device_id: 'D-ff02', geo: 'Dhaka',
    counterparty: { account_id: 'X-771', bank: 'Eastern Bank', name: 'Rakib Traders', first_seen: null },
    memo: 'invest bonus',
  },
};

/** Apply a mutation at a dotted path. */
function mutate(base: Record<string, unknown>, path: string, op: 'delete' | { set: unknown }) {
  const ev = clone(base);
  const keys = path.split('.');
  let cur: any = ev;
  for (const k of keys.slice(0, -1)) cur = cur[k];
  const last = keys[keys.length - 1]!;
  if (op === 'delete') delete cur[last];
  else cur[last] = op.set;
  return ev;
}
const errOf = (ev: Record<string, unknown>) => {
  const r = validate(ev);
  return r.ok ? 'OK' : r.error;
};

/** Every required leaf path of a type spec (skips optional memo; first_seen is key-required). */
function requiredPaths(fields: Record<string, any>, prefix = ''): { path: string; nullable: boolean }[] {
  const out: { path: string; nullable: boolean }[] = [];
  for (const [k, spec] of Object.entries(fields)) {
    const p = prefix + k;
    if (spec.t === 'optStr') continue;
    out.push({ path: p, nullable: spec.t === 'dateOrNull' });
    if (spec.t === 'obj') out.push(...requiredPaths(spec.fields, p + '.'));
  }
  return out;
}

describe('valid examples', () => {
  it('covers all 15 types', () => expect(EVENT_TYPES.length).toBe(15));
  for (const type of EVENT_TYPES) {
    it(`${type} is valid`, () => expect(errOf(VALID[type]!)).toBe('OK'));
  }
  it('Night 0 events are all valid', async () => {
    const fs = await import('node:fs');
    const night = JSON.parse(fs.readFileSync('Night_Watch_Night_0.json', 'utf8'));
    for (const d of night.deliveries) expect(errOf(d.event)).toBe('OK');
  });
import { readFileSync } from 'node:fs';
import { validate } from '../../src/validate.js';

const night0 = JSON.parse(readFileSync(new URL('../fixtures/night0.json', import.meta.url), 'utf8'));
const bySeq = (n: number) => structuredClone(night0.deliveries.find((d: any) => d.event.seq === n).event);
const customer = () => structuredClone(bySeq(2).customer);
const env = (type: string, extra: Record<string, unknown> = {}) => ({
  session_id: 'S-1', seq: 2, type, ts: '2026-12-10T23:00:00+06:00', received_at: '2026-12-10T23:00:01+06:00', ...extra,
});

const err = (o: any) => {
  const r = validate(o);
  return r.ok ? 'OK' : r.error;
};

/** One valid example of every event type. */
const VALID: Record<string, any> = {
  SESSION_START: bySeq(1),
  LOGIN: bySeq(2),
  SIM_SWAP: bySeq(4),
  RULES_UPDATE: bySeq(5),
  TRANSFER: bySeq(6),
  SESSION_END: bySeq(7),
  ANALYST_VERDICT: env('ANALYST_VERDICT', { ref_seq: 6, verdict: 'FRAUD' }),
  BENEFICIARY_ADD: env('BENEFICIARY_ADD', { customer: customer(), beneficiary: { account_id: 'X-1', bank: 'B', name: 'N' } }),
  BILL_PAY: env('BILL_PAY', { customer: customer(), account_id: 'A-113', amount: 500, biller_category: 'ELECTRICITY' }),
  CARD_TXN: env('CARD_TXN', {
    customer: customer(), account_id: 'A-113', amount: 50, card_id: 'K-1',
    merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' }, entry_mode: 'POS',
  }),
  DEVICE_CHANGE: env('DEVICE_CHANGE', { customer: customer(), old_device_id: 'D-1', new_device_id: 'D-2' }),
  MFS_CASHOUT: env('MFS_CASHOUT', { customer: customer(), account_id: 'A-113', amount: 900, agent_id: 'AG-1', geo: 'Dhaka' }),
  PASSWORD_RESET: env('PASSWORD_RESET', { customer: customer(), device_id: 'D-1', method: 'SMS_OTP' }),
  REMITTANCE_IN: env('REMITTANCE_IN', { customer: customer(), account_id: 'A-113', amount: 1000, source_country: 'AE' }),
  SALARY_CREDIT: env('SALARY_CREDIT', { customer: customer(), account_id: 'A-113', amount: 1000, source: 'ACME' }),
};
const v = (t: string) => structuredClone(VALID[t]);

describe('valid events', () => {
  for (const t of Object.keys(VALID)) it(`${t} is valid`, () => expect(err(v(t))).toBe('OK'));
  it('every Night 0 event is valid', () => {
    for (const d of night0.deliveries) expect(err(d.event)).toBe('OK');
  });
  it('ignores unknown extra fields', () => expect(err({ ...v('LOGIN'), amount: 'x', foo: [1] })).toBe('OK'));
  it('memo absent / null / "" are valid', () => {
    const t = v('TRANSFER'); delete t.memo; expect(err(t)).toBe('OK');
    expect(err({ ...v('TRANSFER'), memo: null })).toBe('OK');
    expect(err({ ...v('TRANSFER'), memo: '' })).toBe('OK');
  });
  it('first_seen null and a real date are valid', () => {
    const t = v('TRANSFER'); t.counterparty.first_seen = '2024-02-29'; expect(err(t)).toBe('OK');
  });
  it('empty strings are present and valid', () => expect(err({ ...v('LOGIN'), geo: '' })).toBe('OK'));
  it('received_at equal to ts is valid', () => expect(err({ ...v('LOGIN'), received_at: v('LOGIN').ts })).toBe('OK'));
});

describe('envelope', () => {
  for (const k of ['session_id', 'seq', 'type', 'ts', 'received_at']) {
    it(`${k} absent → MISSING_FIELD`, () => expect(errOf(mutate(VALID.LOGIN!, k, 'delete'))).toBe('MISSING_FIELD'));
    it(`${k} null → MISSING_FIELD`, () => expect(errOf(mutate(VALID.LOGIN!, k, { set: null }))).toBe('MISSING_FIELD'));
  }
  it('session_id not a string', () => expect(errOf(mutate(VALID.LOGIN!, 'session_id', { set: 14 }))).toBe('INVALID_FIELD'));
  for (const bad of [0, -1, 1.5, '3', true, 1e300]) {
    it(`seq ${JSON.stringify(bad)} → INVALID_FIELD (§13 #4)`, () =>
      expect(errOf(mutate(VALID.LOGIN!, 'seq', { set: bad }))).toBe('INVALID_FIELD'));
  }
  for (const bad of [
    '2026-02-30T10:00:00+06:00', '2026-02-29T10:00:00+06:00', '2026-12-10T24:00:00+06:00',
    '2026-12-10T23:60:00+06:00', '2026-12-10T23:20:00', '2026-12-10T23:20:00Z', '2026-12-10 23:20:00+06:00', 5,
  ]) {
    it(`ts ${JSON.stringify(bad)} → INVALID_FIELD (§13 #5)`, () =>
      expect(errOf(mutate(VALID.LOGIN!, 'ts', { set: bad }))).toBe('INVALID_FIELD'));
  }
  it('received_at earlier than ts → INVALID_FIELD (D6)', () =>
    expect(errOf(mutate(VALID.LOGIN!, 'received_at', { set: '2026-12-10T23:19:59+06:00' }))).toBe('INVALID_FIELD'));
  it('received_at equal to ts is fine', () =>
    expect(errOf(mutate(VALID.LOGIN!, 'received_at', { set: '2026-12-10T23:20:00+06:00' }))).toBe('OK'));
  it('type not a string → INVALID_FIELD (D4)', () => expect(errOf(mutate(VALID.LOGIN!, 'type', { set: 5 }))).toBe('INVALID_FIELD'));
  it('unknown type → UNKNOWN_TYPE (§13 #6)', () => expect(errOf(mutate(VALID.LOGIN!, 'type', { set: 'PAYMENT' }))).toBe('UNKNOWN_TYPE'));
  it('lower-case type → UNKNOWN_TYPE', () => expect(errOf(mutate(VALID.LOGIN!, 'type', { set: 'login' }))).toBe('UNKNOWN_TYPE'));
});

describe('every required field of every type', () => {
  for (const type of EVENT_TYPES) {
    for (const { path, nullable } of requiredPaths(TYPE_FIELDS[type])) {
      it(`${type}.${path} absent → MISSING_FIELD`, () =>
        expect(errOf(mutate(VALID[type]!, path, 'delete'))).toBe('MISSING_FIELD'));
      it(`${type}.${path} null → ${nullable ? 'OK' : 'MISSING_FIELD'}`, () =>
        expect(errOf(mutate(VALID[type]!, path, { set: null }))).toBe(nullable ? 'OK' : 'MISSING_FIELD'));
    }
  }
});

describe('type-specific invalid values', () => {
  const cases: [string, string, unknown, string][] = [
    // [type, path, value, expected]
    ['LOGIN', 'customer', {}, 'MISSING_FIELD'],                         // §13 #7
    ['LOGIN', 'customer', 'C-1', 'INVALID_FIELD'],                      // §13 #8
    ['LOGIN', 'customer', [], 'INVALID_FIELD'],
    ['LOGIN', 'success', 'false', 'INVALID_FIELD'],
    ['LOGIN', 'success', 0, 'INVALID_FIELD'],
    ['LOGIN', 'device_id', 7, 'INVALID_FIELD'],
    ['LOGIN', 'device_id', '', 'OK'],                                   // "" is present and valid
    ['LOGIN', 'customer.segment', 'salaried', 'INVALID_FIELD'],
    ['LOGIN', 'customer.age_band', '60', 'INVALID_FIELD'],
    ['LOGIN', 'customer.age_band', '60+', 'OK'],
    ['LOGIN', 'customer.avg_monthly_out', 0, 'OK'],
    ['LOGIN', 'customer.avg_monthly_out', -1, 'INVALID_FIELD'],
    ['LOGIN', 'customer.account_age_days', 1.5, 'INVALID_FIELD'],
    ['TRANSFER', 'counterparty.first_seen', '2026-13-01', 'INVALID_FIELD'], // §13 #10
    ['TRANSFER', 'counterparty.first_seen', '2026-02-30', 'INVALID_FIELD'],
    ['TRANSFER', 'counterparty.first_seen', '2026-12-01', 'OK'],
    ['TRANSFER', 'counterparty.first_seen', 20261201, 'INVALID_FIELD'],
    ['TRANSFER', 'memo', null, 'OK'],                                   // §13 #11
    ['TRANSFER', 'memo', '', 'OK'],
    ['TRANSFER', 'memo', 5, 'INVALID_FIELD'],
    ['MFS_CASHOUT', 'memo', ['x'], 'INVALID_FIELD'],
    ['TRANSFER', 'amount', 0, 'INVALID_FIELD'],                         // §13 #12
    ['TRANSFER', 'amount', -5, 'INVALID_FIELD'],
    ['TRANSFER', 'amount', 10.5, 'INVALID_FIELD'],
    ['TRANSFER', 'amount', '100', 'INVALID_FIELD'],
    ['TRANSFER', 'amount', 1e300, 'INVALID_FIELD'],
    ['TRANSFER', 'rail', 'SWIFT', 'INVALID_FIELD'],                     // §13 #13
    ['TRANSFER', 'rail', 'npsb', 'INVALID_FIELD'],
    ['TRANSFER', 'counterparty', 'X-771', 'INVALID_FIELD'],
    ['CARD_TXN', 'entry_mode', 'pos', 'INVALID_FIELD'],
    ['CARD_TXN', 'merchant', null, 'MISSING_FIELD'],
    ['CARD_TXN', 'merchant.country', 1, 'INVALID_FIELD'],
    ['ANALYST_VERDICT', 'verdict', 'fraud', 'INVALID_FIELD'],
    ['ANALYST_VERDICT', 'ref_seq', '6', 'INVALID_FIELD'],
    ['ANALYST_VERDICT', 'ref_seq', 0, 'INVALID_FIELD'],
    ['ANALYST_VERDICT', 'ref_seq', 99, 'OK'],                           // a future seq is still valid
    ['RULES_UPDATE', 'rules', 'R-2', 'INVALID_FIELD'],
    ['RULES_UPDATE', 'rules', [], 'INVALID_FIELD'],
    ['SESSION_START', 'config.hold_capacity_per_hour', 0, 'OK'],
    ['SESSION_START', 'config.hold_capacity_per_hour', -1, 'INVALID_FIELD'],
    ['SESSION_START', 'config.gap_timeout_ms', 0, 'INVALID_FIELD'],
    ['SESSION_START', 'config.night_end', '2026-12-11T04:00:00', 'INVALID_FIELD'],
    ['SESSION_START', 'config.accounts', {}, 'INVALID_FIELD'],
    ['SESSION_START', 'config.accounts', [], 'OK'],
    ['SESSION_START', 'config.accounts', [null], 'INVALID_FIELD'],
    ['SESSION_START', 'config.accounts', [{ account_id: 'A-1', customer_id: 'C-1' }], 'MISSING_FIELD'],
    ['SESSION_START', 'config.accounts', [{ account_id: 'A-1', customer_id: 'C-1', balance: -1 }], 'INVALID_FIELD'],
    ['SESSION_START', 'config.accounts', [{ account_id: 'A-1', customer_id: 'C-1', balance: 0 }], 'OK'],
    ['SESSION_START', 'config', 'x', 'INVALID_FIELD'],
  ];
  for (const [type, path, value, want] of cases) {
    it(`${type}.${path} = ${JSON.stringify(value)} → ${want}`, () =>
      expect(errOf(mutate(VALID[type]!, path, { set: value }))).toBe(want));
  }
  it('extra unknown fields are ignored', () =>
    expect(errOf({ ...VALID.LOGIN!, amount: 'whatever', foo: { bar: null } })).toBe('OK'));
  it('extra keys inside nested blocks are ignored', () =>
    expect(errOf(mutate(VALID.TRANSFER!, 'counterparty.extra', { set: null }))).toBe('OK'));
    it(`${k} absent → MISSING_FIELD`, () => { const e = v('LOGIN'); delete e[k]; expect(err(e)).toBe('MISSING_FIELD'); });
    it(`${k} null → MISSING_FIELD`, () => expect(err({ ...v('LOGIN'), [k]: null })).toBe('MISSING_FIELD'));
  }
  it.each([0, -1, 1.5, '3', true, 1e300])('seq %s → INVALID_FIELD', (seq) =>
    expect(err({ ...v('LOGIN'), seq })).toBe('INVALID_FIELD'));
  it.each([
    '2026-02-30T10:00:00+06:00', '2026-02-29T10:00:00+06:00', '2026-12-10T24:00:00+06:00',
    '2026-12-10T23:60:00+06:00', '2026-12-10T23:00:00', '2026-12-10T17:00:00Z', '2026-12-10 23:00:00+06:00', 5,
  ])('ts %s → INVALID_FIELD', (ts) => expect(err({ ...v('LOGIN'), ts, received_at: ts })).toBe('INVALID_FIELD'));
  it('session_id not a string → INVALID_FIELD', () => expect(err({ ...v('LOGIN'), session_id: 14 })).toBe('INVALID_FIELD'));
  it('type not a string → INVALID_FIELD', () => expect(err({ ...v('LOGIN'), type: 7 })).toBe('INVALID_FIELD'));
  it('unknown type → UNKNOWN_TYPE', () => expect(err({ ...v('LOGIN'), type: 'PAYMENT' })).toBe('UNKNOWN_TYPE'));
  it('lower-case type → UNKNOWN_TYPE', () => expect(err({ ...v('LOGIN'), type: 'login' })).toBe('UNKNOWN_TYPE'));
  it('received_at earlier than ts → INVALID_FIELD', () =>
    expect(err({ ...v('LOGIN'), received_at: '2026-12-10T22:39:59+06:00' })).toBe('INVALID_FIELD'));
});

describe('type fields', () => {
  it('every required field of every type: absent and null → MISSING_FIELD', () => {
    const skip = new Set(['session_id', 'seq', 'type', 'ts', 'received_at', 'memo']);
    for (const t of Object.keys(VALID)) {
      for (const k of Object.keys(VALID[t]).filter((k) => !skip.has(k))) {
        const a = v(t); delete a[k];
        expect(err(a), `${t}.${k} absent`).toBe('MISSING_FIELD');
        expect(err({ ...v(t), [k]: null }), `${t}.${k} null`).toBe('MISSING_FIELD');
      }
    }
  });
  it('customer {} → MISSING_FIELD; customer "C-1" / [] → INVALID_FIELD', () => {
    expect(err({ ...v('LOGIN'), customer: {} })).toBe('MISSING_FIELD');
    expect(err({ ...v('LOGIN'), customer: 'C-1' })).toBe('INVALID_FIELD');
    expect(err({ ...v('LOGIN'), customer: [] })).toBe('INVALID_FIELD');
  });
  it.each([0, -5, 10.5, '100', 1e300, true])('amount %s → INVALID_FIELD', (amount) =>
    expect(err({ ...v('TRANSFER'), amount })).toBe('INVALID_FIELD'));
  it('enums are exact', () => {
    expect(err({ ...v('TRANSFER'), rail: 'SWIFT' })).toBe('INVALID_FIELD');
    expect(err({ ...v('CARD_TXN'), entry_mode: 'pos' })).toBe('INVALID_FIELD');
    expect(err({ ...v('ANALYST_VERDICT'), verdict: 'fraud' })).toBe('INVALID_FIELD');
    const c = v('LOGIN'); c.customer.segment = 'VIP'; expect(err(c)).toBe('INVALID_FIELD');
    const a = v('LOGIN'); a.customer.age_band = '60'; expect(err(a)).toBe('INVALID_FIELD');
  });
  it('success must be boolean', () => expect(err({ ...v('LOGIN'), success: 'false' })).toBe('INVALID_FIELD'));
  it('first_seen key missing → MISSING_FIELD; bad date → INVALID_FIELD', () => {
    const t = v('TRANSFER'); delete t.counterparty.first_seen; expect(err(t)).toBe('MISSING_FIELD');
    const u = v('TRANSFER'); u.counterparty.first_seen = '2026-13-01'; expect(err(u)).toBe('INVALID_FIELD');
  });
  it('memo 5 → INVALID_FIELD', () => expect(err({ ...v('TRANSFER'), memo: 5 })).toBe('INVALID_FIELD'));
  it('config.accounts must be an array of complete objects', () => {
    const s = v('SESSION_START'); s.config.accounts = 'A-113'; expect(err(s)).toBe('INVALID_FIELD');
    const t = v('SESSION_START'); delete t.config.accounts[0].balance; expect(err(t)).toBe('MISSING_FIELD');
    const u = v('SESSION_START'); u.config.accounts[0].balance = -1; expect(err(u)).toBe('INVALID_FIELD');
    const w = v('SESSION_START'); w.config.gap_timeout_ms = 0; expect(err(w)).toBe('INVALID_FIELD');
  });
  it('rules must be an object', () => expect(err({ ...v('RULES_UPDATE'), rules: 'x' })).toBe('INVALID_FIELD'));
});
