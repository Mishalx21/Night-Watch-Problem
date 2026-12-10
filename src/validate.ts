// OWNER: member A. Stateless validation of one parsed JSON object (PS §7, §8.4; plan §2).
// Session-dependent checks (UNKNOWN_SESSION, UNKNOWN_ACCOUNT) live in session.ts.
import { EVENT_TYPES, type Ev } from './contracts.js';
import { isDate, isTs, tsMs } from './time.js';
import { isPlainObject, isSafeInt } from './util.js';

export type VResult = { ok: true; ev: Ev } | { ok: false; error: string };

type Problem = 'MISSING' | 'INVALID' | null;
/** Checks the value at obj[key]. `present` = the key exists with a non-null value. */
type Check = (obj: Record<string, any>) => Problem;

const SEGMENTS = new Set(['STUDENT', 'SALARIED', 'BUSINESS', 'ELDERLY', 'EXPAT_FAMILY', 'GENERAL']);
const AGE_BANDS = new Set(['18-25', '26-35', '36-45', '46-59', '60+']);
const RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VERDICTS = new Set(['FRAUD', 'LEGIT']);

// ---------- field check builders ----------
/** Required: absent or null → MISSING; present but failing `ok` → INVALID. */
const req = (key: string, ok: (v: unknown) => boolean): Check => (o) => {
  if (!Object.hasOwn(o, key) || o[key] === null) return 'MISSING';
  return ok(o[key]) ? null : 'INVALID';
};
/** Optional (memo): absent or null is fine; otherwise must pass `ok`. */
const opt = (key: string, ok: (v: unknown) => boolean): Check => (o) =>
  !Object.hasOwn(o, key) || o[key] === null || ok(o[key]) ? null : 'INVALID';
/** Key must exist; null is valid (counterparty.first_seen). */
const nullable = (key: string, ok: (v: unknown) => boolean): Check => (o) => {
  if (!Object.hasOwn(o, key)) return 'MISSING';
  return o[key] === null || ok(o[key]) ? null : 'INVALID';
};
/** Required nested object: wrong type → INVALID; then its own fields. */
const block = (key: string, inner: Check[]): Check => (o) => {
  if (!Object.hasOwn(o, key) || o[key] === null) return 'MISSING';
  if (!isPlainObject(o[key])) return 'INVALID';
  return worst(inner.map((c) => c(o[key])));
};
/** Required array whose elements are objects with the given fields. */
const arrayOf = (key: string, inner: Check[]): Check => (o) => {
  if (!Object.hasOwn(o, key) || o[key] === null) return 'MISSING';
  if (!Array.isArray(o[key])) return 'INVALID';
  return worst(o[key].map((el: unknown) => (isPlainObject(el) ? worst(inner.map((c) => c(el))) : 'INVALID')));
};

/** MISSING beats INVALID, so the result never depends on the order of the checks. */
function worst(ps: Problem[]): Problem {
  if (ps.includes('MISSING')) return 'MISSING';
  if (ps.includes('INVALID')) return 'INVALID';
  return null;
}

// ---------- value predicates ----------
const isStr = (v: unknown) => typeof v === 'string';
const isBool = (v: unknown) => typeof v === 'boolean';
const isPosInt = (v: unknown) => isSafeInt(v) && v > 0;
const isNonNegInt = (v: unknown) => isSafeInt(v) && v >= 0;
const inSet = (s: Set<string>) => (v: unknown) => typeof v === 'string' && s.has(v);

// ---------- blocks ----------
const CUSTOMER = block('customer', [
  req('id', isStr),
  req('segment', inSet(SEGMENTS)),
  req('age_band', inSet(AGE_BANDS)),
  req('account_age_days', isNonNegInt),
  req('last_active_days', isNonNegInt),
  req('avg_monthly_out', isNonNegInt),
  req('home_geo', isStr),
]);
const ACCOUNT_ID = req('account_id', isStr);
const AMOUNT = req('amount', isPosInt);
const MEMO = opt('memo', isStr);

const TYPE_FIELDS: Record<string, Check[]> = {
  ANALYST_VERDICT: [req('ref_seq', isPosInt), req('verdict', inSet(VERDICTS))],
  BENEFICIARY_ADD: [CUSTOMER, block('beneficiary', [req('account_id', isStr), req('bank', isStr), req('name', isStr)])],
  BILL_PAY: [CUSTOMER, ACCOUNT_ID, AMOUNT, req('biller_category', isStr)],
  CARD_TXN: [
    CUSTOMER, ACCOUNT_ID, AMOUNT, req('card_id', isStr),
    block('merchant', [req('id', isStr), req('category', isStr), req('country', isStr)]),
    req('entry_mode', inSet(ENTRY_MODES)),
  ],
  DEVICE_CHANGE: [CUSTOMER, req('old_device_id', isStr), req('new_device_id', isStr)],
  LOGIN: [CUSTOMER, req('device_id', isStr), req('geo', isStr), req('success', isBool)],
  MFS_CASHOUT: [CUSTOMER, ACCOUNT_ID, AMOUNT, req('agent_id', isStr), req('geo', isStr), MEMO],
  PASSWORD_RESET: [CUSTOMER, req('device_id', isStr), req('method', isStr)],
  REMITTANCE_IN: [CUSTOMER, ACCOUNT_ID, AMOUNT, req('source_country', isStr)],
  // A ruleset from the grader is always well-formed (RL §1.1); only its presence and type are checked.
  RULES_UPDATE: [req('rules', isPlainObject)],
  SALARY_CREDIT: [CUSTOMER, ACCOUNT_ID, AMOUNT, req('source', isStr)],
  SESSION_END: [],
  SESSION_START: [block('config', [
    req('night_start', isTs),
    req('night_end', isTs),
    req('hold_capacity_per_hour', isNonNegInt),
    req('gap_timeout_ms', isPosInt),
    arrayOf('accounts', [req('account_id', isStr), req('customer_id', isStr), req('balance', isNonNegInt)]),
    req('rules', isPlainObject),
  ])],
  SIM_SWAP: [CUSTOMER],
  TRANSFER: [
    CUSTOMER, ACCOUNT_ID, AMOUNT, req('rail', inSet(RAILS)), req('device_id', isStr), req('geo', isStr),
    block('counterparty', [req('account_id', isStr), req('bank', isStr), req('name', isStr), nullable('first_seen', isDate)]),
    MEMO,
  ],
};

const ENVELOPE_PRESENT = ['session_id', 'seq', 'type', 'ts', 'received_at'];

function toError(p: Problem): string | null {
  return p === 'MISSING' ? 'MISSING_FIELD' : p === 'INVALID' ? 'INVALID_FIELD' : null;
}

export function validate(o: Record<string, any>): VResult {
  // 1. Envelope presence.
  for (const k of ENVELOPE_PRESENT) {
    if (!Object.hasOwn(o, k) || o[k] === null) return { ok: false, error: 'MISSING_FIELD' };
  }
  // 2. Envelope types. A non-string type is INVALID_FIELD (decision D4).
  if (!isStr(o.session_id) || !isPosInt(o.seq) || !isStr(o.type) || !isTs(o.ts) || !isTs(o.received_at)) {
    return { ok: false, error: 'INVALID_FIELD' };
  }
  // 3. Known type.
  if (!EVENT_TYPES.has(o.type)) return { ok: false, error: 'UNKNOWN_TYPE' };
  // 4. Type fields: MISSING beats INVALID.
  const err = toError(worst(TYPE_FIELDS[o.type].map((c) => c(o))));
  if (err) return { ok: false, error: err };
  // 5. Stated guarantee: received_at is never earlier than ts (decision D6).
  if (tsMs(o.received_at) < tsMs(o.ts)) return { ok: false, error: 'INVALID_FIELD' };
  return { ok: true, ev: o as Ev };
}
