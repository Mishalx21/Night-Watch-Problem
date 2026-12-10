// Member A — stateless validation (plan §2.1 checks 2–5, §2.2, §2.3).
// UNKNOWN_SESSION and UNKNOWN_ACCOUNT need session state and live in session.ts.
// Every failure here is HTTP 400 and changes no state.

import type { Ev, EventType } from './contracts.js';
import { isDate, isTs, tsMs } from './time.js';
import { isSafeInt } from './util.js';

export type ValidationResult = { ok: true; ev: Ev } | { ok: false; error: ValidationError };
export type ValidationError = 'MISSING_FIELD' | 'INVALID_FIELD' | 'UNKNOWN_TYPE';

// ---------- field specs ----------

type Spec =
  | { t: 'str' }                                   // any string, "" allowed
  | { t: 'int'; min: number }                      // safe integer >= min
  | { t: 'bool' }
  | { t: 'enum'; values: readonly string[] }
  | { t: 'ts' }                                    // §2.3 timestamp
  | { t: 'dateOrNull' }                            // key required; null allowed; else YYYY-MM-DD
  | { t: 'optStr' }                                // may be absent or null; else string
  | { t: 'obj'; fields: Record<string, Spec> }     // plain object; extra keys ignored
  | { t: 'arr'; of: Spec }
  | { t: 'anyObj' };                               // plain object, contents not checked

const STR: Spec = { t: 'str' };
const POS_INT: Spec = { t: 'int', min: 1 };
const NONNEG_INT: Spec = { t: 'int', min: 0 };
const BOOL: Spec = { t: 'bool' };
const TS: Spec = { t: 'ts' };
const enumOf = (...values: string[]): Spec => ({ t: 'enum', values });
const obj = (fields: Record<string, Spec>): Spec => ({ t: 'obj', fields });

export const SEGMENTS = ['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL'] as const;
export const AGE_BANDS = ['18-25', '26-35', '36-45', '46-59', '60+'] as const;
export const RAILS = ['NPSB', 'BEFTN', 'RTGS', 'INTERNAL'] as const;

const CUSTOMER = obj({
  id: STR,
  segment: enumOf(...SEGMENTS),
  age_band: enumOf(...AGE_BANDS),
  account_age_days: NONNEG_INT,
  last_active_days: NONNEG_INT,
  avg_monthly_out: NONNEG_INT,
  home_geo: STR,
});

const RULESET: Spec = { t: 'anyObj' }; // RL §1.1: rulesets are always well-formed

/** Required fields per type, besides the envelope (plan §2.2). */
export const TYPE_FIELDS: Record<EventType, Record<string, Spec>> = {
  ANALYST_VERDICT: { ref_seq: POS_INT, verdict: enumOf('FRAUD', 'LEGIT') },
  BENEFICIARY_ADD: { customer: CUSTOMER, beneficiary: obj({ account_id: STR, bank: STR, name: STR }) },
  BILL_PAY: { customer: CUSTOMER, account_id: STR, amount: POS_INT, biller_category: STR },
  CARD_TXN: {
    customer: CUSTOMER, account_id: STR, amount: POS_INT, card_id: STR,
    merchant: obj({ id: STR, category: STR, country: STR }), entry_mode: enumOf('ONLINE', 'POS'),
  },
  DEVICE_CHANGE: { customer: CUSTOMER, old_device_id: STR, new_device_id: STR },
  LOGIN: { customer: CUSTOMER, device_id: STR, geo: STR, success: BOOL },
  MFS_CASHOUT: { customer: CUSTOMER, account_id: STR, amount: POS_INT, agent_id: STR, geo: STR, memo: { t: 'optStr' } },
  PASSWORD_RESET: { customer: CUSTOMER, device_id: STR, method: STR },
  REMITTANCE_IN: { customer: CUSTOMER, account_id: STR, amount: POS_INT, source_country: STR },
  RULES_UPDATE: { rules: RULESET },
  SALARY_CREDIT: { customer: CUSTOMER, account_id: STR, amount: POS_INT, source: STR },
  SESSION_END: {},
  SESSION_START: {
    config: obj({
      night_start: TS,
      night_end: TS,
      hold_capacity_per_hour: NONNEG_INT,
      gap_timeout_ms: POS_INT,
      accounts: { t: 'arr', of: obj({ account_id: STR, customer_id: STR, balance: NONNEG_INT }) },
      rules: RULESET,
    }),
  },
  SIM_SWAP: { customer: CUSTOMER },
  TRANSFER: {
    customer: CUSTOMER, account_id: STR, amount: POS_INT, rail: enumOf(...RAILS), device_id: STR, geo: STR,
    counterparty: obj({ account_id: STR, bank: STR, name: STR, first_seen: { t: 'dateOrNull' } }),
    memo: { t: 'optStr' },
  },
};

export const EVENT_TYPES = Object.keys(TYPE_FIELDS) as EventType[];
const EVENT_TYPE_SET: ReadonlySet<string> = new Set(EVENT_TYPES);

// ---------- walker ----------

interface Acc { missing: boolean; invalid: boolean }

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o: Record<string, unknown>, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** Records problems in acc. hasKey = the key exists in the parent object. */
function walk(value: unknown, hasKey: boolean, spec: Spec, acc: Acc): void {
  if (spec.t === 'optStr') {
    if (hasKey && value !== null && typeof value !== 'string') acc.invalid = true;
    return;
  }
  if (spec.t === 'dateOrNull') {
    if (!hasKey) acc.missing = true;
    else if (value !== null && !isDate(value)) acc.invalid = true;
    return;
  }
  if (!hasKey || value === null || value === undefined) {
    acc.missing = true;
    return;
  }
  switch (spec.t) {
    case 'str':
      if (typeof value !== 'string') acc.invalid = true;
      return;
    case 'int':
      if (!isSafeInt(value) || value < spec.min) acc.invalid = true;
      return;
    case 'bool':
      if (typeof value !== 'boolean') acc.invalid = true;
      return;
    case 'enum':
      if (typeof value !== 'string' || !spec.values.includes(value)) acc.invalid = true;
      return;
    case 'ts':
      if (!isTs(value)) acc.invalid = true;
      return;
    case 'anyObj':
      if (!isPlainObject(value)) acc.invalid = true;
      return;
    case 'obj':
      if (!isPlainObject(value)) { acc.invalid = true; return; }
      walkFields(value, spec.fields, acc);
      return;
    case 'arr':
      if (!Array.isArray(value)) { acc.invalid = true; return; }
      for (const el of value) {
        if (el === null || el === undefined) acc.invalid = true; // a null element is a bad element, not a missing field
        else walk(el, true, spec.of, acc);
      }
      return;
  }
}

function walkFields(o: Record<string, unknown>, fields: Record<string, Spec>, acc: Acc): void {
  for (const [k, spec] of Object.entries(fields)) walk(o[k], has(o, k), spec, acc);
}

// ---------- entry ----------

const ENVELOPE = ['session_id', 'seq', 'type', 'ts', 'received_at'] as const;

/** Stateless checks, in plan §2.1 order. `body` is already a JSON object (server.ts checked). */
export function validate(body: Record<string, unknown>): ValidationResult {
  // 2. envelope MISSING_FIELD
  for (const k of ENVELOPE) {
    if (!has(body, k) || body[k] === null) return { ok: false, error: 'MISSING_FIELD' };
  }
  // 3. envelope INVALID_FIELD (D4: non-string type is INVALID_FIELD; D6: received_at < ts is INVALID_FIELD)
  const { session_id, seq, type, ts, received_at } = body;
  if (typeof session_id !== 'string') return { ok: false, error: 'INVALID_FIELD' };
  if (!isSafeInt(seq) || seq < 1) return { ok: false, error: 'INVALID_FIELD' };
  if (typeof type !== 'string') return { ok: false, error: 'INVALID_FIELD' };
  if (!isTs(ts) || !isTs(received_at)) return { ok: false, error: 'INVALID_FIELD' };
  if (tsMs(received_at) < tsMs(ts)) return { ok: false, error: 'INVALID_FIELD' };
  // 4. UNKNOWN_TYPE
  if (!EVENT_TYPE_SET.has(type)) return { ok: false, error: 'UNKNOWN_TYPE' };
  // 5. type fields: MISSING_FIELD first, then INVALID_FIELD
  const acc: Acc = { missing: false, invalid: false };
  walkFields(body, TYPE_FIELDS[type as EventType], acc);
  if (acc.missing) return { ok: false, error: 'MISSING_FIELD' };
  if (acc.invalid) return { ok: false, error: 'INVALID_FIELD' };
  return { ok: true, ev: body as Ev };
}
