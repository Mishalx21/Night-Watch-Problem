// The keyword table as data (RL §2): built-in facts and every f.* feature.
import type { Ev, EventType } from '../contracts.js';

export const BUILTIN_FACTS: ReadonlySet<string> = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

export interface FeatureDef {
  name: string;
  agg: 'count' | 'sum' | 'max' | 'distinct' | 'latest' | 'minsSince';
  types: EventType[];          // which past event types count
  key: string;                 // path shared with the current event
  windowMin?: number;          // undefined = whole night (latest / minsSince)
  includeCurrent: boolean;     // "the current event also counts if it qualifies"
  filter?: (e: Ev) => boolean;
  field?: string;              // what distinct / latest read
}

const OUT4: EventType[] = ['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY'];
const failed = (e: Ev) => e.success === false;
const succeeded = (e: Ev) => e.success === true;
const newPayee = (e: Ev) => e.counterparty?.first_seen === undefined || e.counterparty?.first_seen === null;

const count = (name: string, types: EventType[], key: string, windowMin: number, extra: Partial<FeatureDef> = {}): FeatureDef =>
  ({ name, agg: 'count', types, key, windowMin, includeCurrent: false, ...extra });
const sum = (name: string, types: EventType[], key: string, windowMin: number, extra: Partial<FeatureDef> = {}): FeatureDef =>
  ({ name, agg: 'sum', types, key, windowMin, includeCurrent: false, ...extra });
const max = (name: string, types: EventType[], key: string, windowMin: number, includeCurrent = false): FeatureDef =>
  ({ name, agg: 'max', types, key, windowMin, includeCurrent });
const distinct = (name: string, types: EventType[], key: string, windowMin: number, field: string, includeCurrent: boolean): FeatureDef =>
  ({ name, agg: 'distinct', types, key, windowMin, includeCurrent, field });
const latest = (name: string, types: EventType[], key: string, field: string): FeatureDef =>
  ({ name, agg: 'latest', types, key, includeCurrent: false, field });
const minsSince = (name: string, types: EventType[], key: string, filter?: (e: Ev) => boolean): FeatureDef =>
  ({ name, agg: 'minsSince', types, key, includeCurrent: false, ...(filter ? { filter } : {}) });

export const FEATURES: FeatureDef[] = [
  distinct('f.agents_90m', ['MFS_CASHOUT'], 'account_id', 90, 'agent_id', true),
  count('f.bills_20m', ['BILL_PAY'], 'account_id', 20),
  count('f.card_30m', ['CARD_TXN'], 'card_id', 30),
  count('f.card_cnt_5m', ['CARD_TXN'], 'card_id', 5),
  count('f.card_count_10m', ['CARD_TXN'], 'card_id', 10),
  max('f.card_max_120m', ['CARD_TXN'], 'card_id', 120, true),
  max('f.card_max_30m', ['CARD_TXN'], 'card_id', 30),
  count('f.card_txn_15m', ['CARD_TXN'], 'card_id', 15),
  count('f.cash_count_60m', ['MFS_CASHOUT'], 'customer.id', 60),
  max('f.cash_max_45m', ['MFS_CASHOUT'], 'account_id', 45),
  count('f.cashouts_10m', ['MFS_CASHOUT'], 'account_id', 10),
  distinct('f.cp_senders_30m', ['TRANSFER'], 'counterparty.account_id', 30, 'account_id', true),
  sum('f.cust_amt_60m', ['TRANSFER', 'LOGIN'], 'customer.id', 60),
  count('f.dev_big_60m', ['TRANSFER', 'MFS_CASHOUT'], 'device_id', 60, { filter: (e) => typeof e.amount === 'number' && e.amount >= 10000 }),
  count('f.dev_fail_30m', ['LOGIN'], 'device_id', 30, { filter: failed }),
  distinct('f.dev_people_60m', ['LOGIN', 'TRANSFER'], 'device_id', 60, 'customer.id', false),
  distinct('f.devices_60m', ['LOGIN'], 'customer.id', 60, 'device_id', false),
  count('f.failed_25m', ['LOGIN'], 'customer.id', 25, { filter: failed }),
  ...[20, 30, 45, 60].map((n) => count(`f.failed_logins_${n}m`, ['LOGIN'], 'customer.id', n, { filter: failed })),
  latest('f.last_memo', ['TRANSFER'], 'account_id', 'memo'),
  latest('f.last_out_memo', ['TRANSFER', 'MFS_CASHOUT'], 'account_id', 'memo'),
  latest('f.last_reset_method', ['PASSWORD_RESET'], 'customer.id', 'method'),
  minsSince('f.mins_since_device_change', ['DEVICE_CHANGE'], 'customer.id'),
  minsSince('f.mins_since_fail', ['LOGIN'], 'customer.id', failed),
  minsSince('f.mins_since_login', ['LOGIN'], 'customer.id', succeeded),
  minsSince('f.mins_since_out', OUT4, 'account_id'),
  minsSince('f.mins_since_reset', ['PASSWORD_RESET'], 'customer.id'),
  minsSince('f.mins_since_sim_swap', ['SIM_SWAP'], 'customer.id'),
  latest('f.new_device', ['DEVICE_CHANGE'], 'customer.id', 'new_device_id'),
  count('f.out_cnt_60m', OUT4, 'account_id', 60),
  ...[10, 15, 20, 25, 30].map((n) => count(`f.out_count_${n}m`, OUT4, 'account_id', n)),
  sum('f.out_new_sum_90m', ['TRANSFER'], 'account_id', 90, { filter: newPayee }),
  sum('f.out_sum_30m_inc', OUT4, 'account_id', 30, { includeCurrent: true }),
  ...[15, 30, 60, 90].map((n) => sum(`f.out_sum_${n}m`, OUT4, 'account_id', n)),
  distinct('f.payers_60m', ['TRANSFER'], 'counterparty.account_id', 60, 'account_id', false),
  distinct('f.senders_15m', ['TRANSFER'], 'counterparty.account_id', 15, 'account_id', true),
  distinct('f.senders_to_cp_60m', ['TRANSFER'], 'counterparty.account_id', 60, 'account_id', true),
  count('f.small_card_10m', ['CARD_TXN'], 'card_id', 10, { filter: (e) => typeof e.amount === 'number' && e.amount <= 100 }),
  max('f.tr_max_60m', ['TRANSFER'], 'account_id', 60),
];

export const FEATURE_BY_NAME: ReadonlyMap<string, FeatureDef> = new Map(FEATURES.map((d) => [d.name, d]));

/** True only for built-in facts and f.* features the table defines (event.* paths are separate). */
export const isTableKeyword = (n: string): boolean => BUILTIN_FACTS.has(n) || FEATURE_BY_NAME.has(n);
