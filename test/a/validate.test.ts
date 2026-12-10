import { describe, expect, it } from 'vitest';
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
  it('type not a string → INVALID_FIELD (D4)', () => expect(err({ ...v('LOGIN'), type: 7 })).toBe('INVALID_FIELD'));
  it('unknown type → UNKNOWN_TYPE', () => expect(err({ ...v('LOGIN'), type: 'PAYMENT' })).toBe('UNKNOWN_TYPE'));
  it('lower-case type → UNKNOWN_TYPE', () => expect(err({ ...v('LOGIN'), type: 'login' })).toBe('UNKNOWN_TYPE'));
  it('received_at earlier than ts → INVALID_FIELD (D6)', () =>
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
