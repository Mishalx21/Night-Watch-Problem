// Calls Gemini for real. Skipped when no LLM_API_KEY (reads .env if present).
import { describe, expect, it } from 'vitest';
import { compileTextUncached } from '../../src/rules/compiler.js';
import { NIGHT0_TEXTS } from '../../src/rules/index.js';
import type { Body } from '../../src/rules/normalize.js';
import { canonBody } from './compiler.test.js';

try { process.loadEnvFile(); } catch { /* no .env */ }
const hasKey = !!(process.env.LLM_API_KEYS || process.env.LLM_API_KEY || process.env.GEMINI_API_KEY || process.env.GROQ_API_KEY || process.env.OPENROUTER_API_KEY);

const leaf = (fact: string, op: string, value?: unknown) => (value === undefined ? { fact, op } : { fact, op, value });
const out = (decision: string, reason: string, stop: boolean, freeze = false) =>
  ({ then: { decision, reason, freeze }, stop }) as Pick<Body, 'then' | 'stop'>;

const CASES: [string, string, Body][] = [
  ...NIGHT0_TEXTS.map(([t, b], i): [string, string, Body] => [`Night 0 text ${i + 1}`, t, b]),
  ['paraphrase of R-ATO-03',
    "Hold it for the analysts as an account takeover and keep checking the rest, if both of these are true: the customer failed to log in at least 2 times in the 45 minutes before this event, and the customer's latest SIM swap was 60 minutes ago or less.",
    NIGHT0_TEXTS[2]![1]],
  ['card testing, 5-minute card counter',
    "Decline it as card testing and freeze the account if both it's a card payment and the same card was used for 3 or more card payments in the 5 minutes before this one. Don't check any further rules.",
    { when: { all: [leaf('event.type', 'eq', 'CARD_TXN'), leaf('f.card_cnt_5m', 'gte', 3)] }, ...out('DECLINE', 'CARD_TESTING', true, true) }],
  ['60-minute outgoing count → f.out_cnt_60m',
    'Hold it for the analysts as mule activity if the account made more than 4 outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 60 minutes before this one, and keep checking the rest.',
    { when: leaf('f.out_cnt_60m', 'gt', 4), ...out('HOLD', 'MULE_ACTIVITY', false) }],
  ['typed value trap: the number 1',
    'Approve it with no fraud reason if whether the payee is new equals the number 1, and keep checking the rest.',
    { when: leaf('counterparty.is_new', 'eq', 1), ...out('APPROVE', 'NONE', false) }],
  ['age band + contains_any',
    'Hold it for the analysts as a social engineering scam if both the customer is aged 60 or more and the memo contains any of these, ignoring case: "lottery", "prize". Keep checking the rest.',
    { when: { all: [leaf('event.customer.age_band', 'eq', '60+'), leaf('event.memo', 'contains_any', ['lottery', 'prize'])] }, ...out('HOLD', 'SOCIAL_ENGINEERING_SCAM', false) }],
  ['undefined window stays undefined',
    "Decline it as mule activity if the account made 2 or more outgoing payments (transfers, MFS cash-outs, card payments or bill payments) in the 45 minutes before this one, and don't check any further rules.",
    { when: leaf('f.out_count_45m', 'gte', 2), ...out('DECLINE', 'MULE_ACTIVITY', true) }],
  ['not + either/or + is_missing + rail word',
    "Decline it as mule activity when both of these are true: it is not the case that either it was sent by BEFTN or the customer is a student; and the payee's bank is missing or null. Don't check any further rules.",
    { when: { all: [
      { not: { any: [leaf('event.rail', 'eq', 'BEFTN'), leaf('event.customer.segment', 'eq', 'STUDENT')] } },
      leaf('event.counterparty.bank', 'is_missing'),
    ] }, ...out('DECLINE', 'MULE_ACTIVITY', true) }],
];

describe.skipIf(!hasKey)('LLM compiler (live Gemini)', () => {
  it('compiles every case to the expected rule', { timeout: 60_000 }, async () => {
    const t0 = Date.now();
    const results = await Promise.all(CASES.map(async ([name, text, want]) => {
      const s = Date.now();
      const got = await compileTextUncached(text);
      return { name, ms: Date.now() - s, ok: !!got && JSON.stringify(canonBody(got)) === JSON.stringify(canonBody(want)), got, want };
    }));
    for (const r of results) {
      console.log(`${r.ok ? 'PASS' : 'FAIL'} ${r.ms} ms  ${r.name}`);
      if (!r.ok) console.log('   got: ', JSON.stringify(r.got), '\n   want:', JSON.stringify(r.want));
    }
    console.log(`all ${CASES.length} in parallel: ${Date.now() - t0} ms`);
    expect(results.filter((r) => !r.ok).map((r) => r.name)).toEqual([]);
  });
});
