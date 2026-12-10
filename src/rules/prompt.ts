// Member B — the LLM prompt (plan §7.2). Feature meanings are generated from the same FEATURES table the
// engine computes from, so the model is never told about a feature that does not exist.
import type { EventType } from '../contracts.js';
import { FEATURES, type FeatureDef } from './keywords.js';

const PLAIN_TYPE: Record<EventType, string> = {
  ANALYST_VERDICT: 'analyst verdicts', BENEFICIARY_ADD: 'beneficiary adds', BILL_PAY: 'bill payments',
  CARD_TXN: 'card payments', DEVICE_CHANGE: 'device changes', LOGIN: 'logins', MFS_CASHOUT: 'MFS cash-outs',
  PASSWORD_RESET: 'password resets', REMITTANCE_IN: 'incoming remittances', RULES_UPDATE: 'rules updates',
  SALARY_CREDIT: 'salary credits', SESSION_END: 'session ends', SESSION_START: 'session starts',
  SIM_SWAP: 'SIM swaps', TRANSFER: 'transfers',
};
const PLAIN_KEY: Record<string, string> = {
  account_id: 'the same account', 'customer.id': 'the same customer', card_id: 'the same card',
  device_id: 'the same device', 'counterparty.account_id': 'the same payee account',
};
const FILTER_TEXT: Record<string, string> = {
  'f.dev_big_60m': ' whose amount is at least 10000',
  'f.dev_fail_30m': ' whose login failed (success false)',
  'f.failed_25m': ' whose login failed (success false)',
  'f.failed_logins_20m': ' whose login failed (success false)',
  'f.failed_logins_30m': ' whose login failed (success false)',
  'f.failed_logins_45m': ' whose login failed (success false)',
  'f.failed_logins_60m': ' whose login failed (success false)',
  'f.mins_since_fail': ' whose login failed (success false)',
  'f.mins_since_login': ' whose login succeeded (success true)',
  'f.out_new_sum_90m': ' to a payee never paid before (first_seen missing or null)',
  'f.small_card_10m': ' whose amount is at most 100',
};

function describe(d: FeatureDef): string {
  const types = d.types.map((t) => PLAIN_TYPE[t]).join(' or ');
  const of = `${types} of ${PLAIN_KEY[d.key] ?? d.key}${FILTER_TEXT[d.name] ?? ''}`;
  const win = d.windowMin !== undefined ? ` in the ${d.windowMin} minutes before this event` : '';
  const cur = d.includeCurrent ? '; the current event ALSO counts' : '; the current event does not count';
  switch (d.agg) {
    case 'count': return `number of earlier ${of}${win}${cur}`;
    case 'sum': return `sum of amounts of earlier ${of}${win}${cur}`;
    case 'max': return `largest amount among earlier ${of}${win}${cur}`;
    case 'distinct': return `number of different ${d.field} values among earlier ${of}${win}${cur}`;
    case 'latest': return `the ${d.field} of the latest earlier event among ${of}`;
    case 'minsSince': return `whole minutes since the latest earlier event among ${of}`;
  }
}

const FEATURE_LINES = FEATURES.map((d) => `- ${d.name}: ${describe(d)}`).join('\n');

export const SYSTEM_PROMPT = `You translate ONE fraud rule, spoken in English by a bank's risk desk, into an exact JSON rule.
Output ONLY one JSON object:
{"when": <condition>, "then": {"decision": "APPROVE"|"HOLD"|"DECLINE", "reason": <REASON>, "freeze": true|false}, "stop": true|false}
<condition> is one of:
  {"fact": <keyword>, "op": <operator>, "value": <value>}
  {"all": [<condition>, ...]}   {"any": [<condition>, ...]}   {"not": <condition>}
Operators: eq, neq, gt, gte, lt, lte, in, not_in, contains_any, is_missing (is_missing takes no value).
REASON is one of: ACCOUNT_TAKEOVER, MULE_ACTIVITY, SOCIAL_ENGINEERING_SCAM, CARD_TESTING, DORMANT_REACTIVATION, NONE.

HOW THE DESK SPEAKS (always followed):
- "X or more" / "at least X" -> gte. "X or less" / "no more than X" -> lte. "more than X" -> gt. "less than X" -> lt.
- "is not equal to" / "is something other than" -> neq. "it is not the case that ..." -> {"not": ...} around exactly the group it covers. "is missing or null" -> is_missing.
- "is one of ..." -> in. "is none of ..." -> not_in (also for a one-element list). "contains any of these, ignoring case: ..." -> contains_any.
- Grouping: "both ... and ..." -> all; "either ... or ..." -> any; "all of these: ..." -> all; "any one of these: ..." -> any; a spoken list like "three things come together: a, b, c" -> all.
- Numbers exactly as written (may be negative). Keep the value TYPE exactly as said: "the number 1" -> 1; "the string \\"7000\\"" -> "7000"; true / false / null literally.
- Text in double quotes is copied EXACTLY (case, spaces, Bangla) as a string value.
- Published enums said in plain words map to the exact enum value:
  rails NPSB, BEFTN, RTGS, INTERNAL ("sent by RTGS" -> event.rail eq "RTGS");
  segments STUDENT, SALARIED, BUSINESS, ELDERLY, EXPAT_FAMILY, GENERAL ("elderly customers" -> event.customer.segment eq "ELDERLY");
  age bands "18-25", "26-35", "36-45", "46-59", "60+" ("aged 60 or more" -> event.customer.age_band eq "60+", NOT a number comparison);
  entry modes ONLINE, POS; verdicts FRAUD, LEGIT.
- Event kinds: "it's a transfer" -> event.type eq "TRANSFER"; card payment -> "CARD_TXN"; MFS cash-out -> "MFS_CASHOUT"; bill payment -> "BILL_PAY".
- "a transfer to a payee they have never paid before" -> ONLY {"fact":"counterparty.is_new","op":"eq","value":true} (no extra event.type leaf).
- Empty lists/groups: "one of an empty list of values, which is never true" -> in []; "none of an empty list of values" -> not_in []; "all of an empty list of conditions are met, which is always true" -> {"all": []}; "any of an empty list of conditions, which is never true" -> {"any": []}.
- Translate EXACTLY. Never add, drop or "fix" anything, even if the rule looks wrong or contradicts its reason. Every part said goes in; nothing else.
- If the rule mentions something the keyword list below does not define (e.g. a risk score), use the fact "UNDEFINED:<short_name>". If it mentions a feature family with a window that is not listed, write that family's name with the spoken window (e.g. "f.out_count_45m"); NEVER pick a nearby window.
- Outcome words: "approve it" / "hold it (for the analysts)" / "decline it". Reasons: "as an account takeover" -> ACCOUNT_TAKEOVER; "as mule activity" -> MULE_ACTIVITY; "as a social engineering scam" -> SOCIAL_ENGINEERING_SCAM; "as card testing" -> CARD_TESTING; "as a dormant reactivation" -> DORMANT_REACTIVATION; "with no fraud reason" -> NONE.
  "freeze the account" -> freeze true; otherwise freeze false. "don't check any further rules" -> stop true; "keep checking the rest" -> stop false.

KEYWORDS (use exactly these names):
Event fields of the CURRENT event: event.type, event.amount, event.account_id, event.customer.id, event.customer.segment, event.customer.age_band, event.customer.account_age_days (days since the account was opened), event.customer.last_active_days (days since last active before tonight), event.customer.avg_monthly_out, event.customer.home_geo, event.geo, event.device_id, event.rail, event.memo, event.counterparty.account_id, event.counterparty.bank, event.counterparty.name, event.counterparty.first_seen, event.agent_id, event.card_id, event.merchant.id, event.merchant.category, event.merchant.country, event.entry_mode, event.biller_category, event.source, event.source_country, event.success, event.old_device_id, event.new_device_id, event.method, event.beneficiary.account_id, event.beneficiary.bank, event.beneficiary.name, event.ref_seq, event.verdict.
Built-in facts:
- account.balance: what the customer could still spend from the account just before this event
- txn.hour: hour (0-23) on the Dhaka clock when the event happened
- txn.geo_is_home: whether the event's geo is exactly the customer's home geo
- txn.amount_pct_of_monthly_avg: floor(amount x 100 / max(1, avg monthly outgoing))
- counterparty.is_new: whether this is a transfer to a payee this customer has never paid before
- counterparty.first_seen_days: how many days ago (Dhaka calendar) the customer first paid this payee
- counterparty.confirmed_fraud: whether the bank's analysts have confirmed this payee as a fraudster
- counterparty.mins_since_beneficiary_add: full minutes since this customer last added this payee as a beneficiary
Features ("outgoing payments" always means transfers, MFS cash-outs, card payments or bill payments):
${FEATURE_LINES}
Look-alike features: the WINDOW and whether the current event counts decide the name. E.g. outgoing-payment count over 60 minutes is f.out_cnt_60m (not f.out_count_60m); failed logins over 25 minutes is f.failed_25m.`;

/** Worked examples (Night 0 from RL §1.7 plus two synthetic ones covering other operators). */
export const EXAMPLES: { text: string; json: unknown }[] = [
  {
    text: "If the customer's SIM was swapped 60 minutes ago or less, and it's a transfer to a payee they have never paid before, and on top of both of those either the amount is 50000 Taka or more or the account has already sent 1 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 10 minutes before this one, then decline it as an account takeover, freeze the account, and don't check any further rules.",
    json: { when: { all: [
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
      { fact: 'counterparty.is_new', op: 'eq', value: true },
      { any: [{ fact: 'event.amount', op: 'gte', value: 50000 }, { fact: 'f.out_count_10m', op: 'gte', value: 1 }] },
    ] }, then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true },
  },
  {
    text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.',
    json: { when: { all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ] }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false },
  },
  {
    text: 'Hold it for the analysts as a social engineering scam if both the memo contains any of these, ignoring case: "invest", "bonus", and the merchant\'s country is none of these: "BD". Keep checking the rest.',
    json: { when: { all: [
      { fact: 'event.memo', op: 'contains_any', value: ['invest', 'bonus'] },
      { fact: 'event.merchant.country', op: 'not_in', value: ['BD'] },
    ] }, then: { decision: 'HOLD', reason: 'SOCIAL_ENGINEERING_SCAM', freeze: false }, stop: false },
  },
  {
    text: "Decline it as mule activity when both of these are true: it is not the case that either it was sent by RTGS or the customer is aged 60 or more; and the payee's name is missing or null. Don't check any further rules.",
    json: { when: { all: [
      { not: { any: [
        { fact: 'event.rail', op: 'eq', value: 'RTGS' },
        { fact: 'event.customer.age_band', op: 'eq', value: '60+' },
      ] } },
      { fact: 'event.counterparty.name', op: 'is_missing' },
    ] }, then: { decision: 'DECLINE', reason: 'MULE_ACTIVITY', freeze: false }, stop: true },
  },
];

export function userPrompt(text: string, feedback?: { previous: string; problems: string[] }): string {
  const shots = EXAMPLES.map((e) => `Rule: ${e.text}\nJSON: ${JSON.stringify(e.json)}`).join('\n\n');
  let p = `${shots}\n\nRule: ${text}\nJSON:`;
  if (feedback) {
    p += `\n\nYour previous answer was:\n${feedback.previous}\nIt has these problems:\n- ${feedback.problems.join('\n- ')}\nOutput the corrected JSON only.`;
  }
  return p;
}
