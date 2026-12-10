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
});
