import fs from 'node:fs';
import { describe, expect, it } from 'vitest';
import { crosscheck } from '../../src/rules/crosscheck.js';
import { neverMatching, parseOutcome } from '../../src/rules/fallback.js';
import { NIGHT0_TEXTS } from '../../src/rules/index.js';
import { normalize, remapFact, type Body } from '../../src/rules/normalize.js';

/** Order-insensitive form of a condition tree, for comparing compiles. */
function canonCond(c: any): any {
  if (c.all) return { all: c.all.map(canonCond).sort((a: any, b: any) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
  if (c.any) return { any: c.any.map(canonCond).sort((a: any, b: any) => JSON.stringify(a).localeCompare(JSON.stringify(b))) };
  if (c.not) return { not: canonCond(c.not) };
  return c.op === 'is_missing' ? { fact: c.fact, op: c.op } : { fact: c.fact, op: c.op, value: c.value };
}
export const canonBody = (b: Body) => ({ when: canonCond(b.when), then: { ...b.then, freeze: b.then.freeze === true }, stop: b.stop });

describe('Night 0 seed texts', () => {
  it('match the rule texts in Night_Watch_Night_0.json exactly', () => {
    const night = JSON.parse(fs.readFileSync('Night_Watch_Night_0.json', 'utf8'));
    const texts = night.deliveries.flatMap((d: any) =>
      (d.event.config?.rules ?? d.event.rules)?.rules.map((r: any) => r.text) ?? []);
    expect(new Set(texts)).toEqual(new Set(NIGHT0_TEXTS.map(([t]) => t)));
  });
});

describe('remapFact (look-alike families)', () => {
  it.each([
    ['f.out_count_60m', 'f.out_cnt_60m'], ['f.out_cnt_10m', 'f.out_count_10m'], ['f.out_count_45m', 'f.out_count_45m'],
    ['f.failed_logins_25m', 'f.failed_25m'], ['f.failed_45m', 'f.failed_logins_45m'],
    ['f.card_count_5m', 'f.card_cnt_5m'], ['f.card_30m', 'f.card_30m'], ['f.card_cnt_15m', 'f.card_txn_15m'],
    ['f.mins_since_sim_swap', 'f.mins_since_sim_swap'], ['event.amount', 'event.amount'],
  ])('%s → %s', (a, b) => expect(remapFact(a)).toBe(b));
});

describe('normalize', () => {
  it('accepts a good rule and forces freeze false on non-DECLINE', () => {
    const r = normalize(JSON.stringify({ when: { fact: 'event.amount', op: 'gte', value: 5 }, then: { decision: 'HOLD', reason: 'NONE', freeze: true }, stop: false }));
    expect(r).toEqual({ ok: true, body: { when: { fact: 'event.amount', op: 'gte', value: 5 }, then: { decision: 'HOLD', reason: 'NONE', freeze: false }, stop: false } });
  });
  it('strips code fences', () => {
    expect(normalize('```json\n{"when":{"all":[]},"then":{"decision":"APPROVE","reason":"NONE"},"stop":true}\n```').ok).toBe(true);
  });
  it.each([
    ['not json', 'nope'],
    ['bad op', JSON.stringify({ when: { fact: 'event.amount', op: 'between', value: 1 }, then: { decision: 'HOLD', reason: 'NONE' }, stop: false })],
    ['in without array', JSON.stringify({ when: { fact: 'event.rail', op: 'in', value: 'RTGS' }, then: { decision: 'HOLD', reason: 'NONE' }, stop: false })],
    ['bad decision', JSON.stringify({ when: { all: [] }, then: { decision: 'REVIEW', reason: 'NONE' }, stop: false })],
    ['bad reason', JSON.stringify({ when: { all: [] }, then: { decision: 'HOLD', reason: 'FRAUD' }, stop: false })],
    ['missing stop', JSON.stringify({ when: { all: [] }, then: { decision: 'HOLD', reason: 'NONE' } })],
  ])('rejects: %s', (_n, text) => expect(normalize(text).ok).toBe(false));
});

describe('outcome parser', () => {
  it('reads Night 0 outcomes', () => {
    expect(parseOutcome(NIGHT0_TEXTS[0]![0])).toEqual({ decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true });
    expect(parseOutcome(NIGHT0_TEXTS[1]![0])).toEqual({ decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true, stop: true });
    expect(parseOutcome(NIGHT0_TEXTS[2]![0])).toEqual({ decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false, stop: false });
  });
  it('"both of these hold" is not a HOLD decision', () => {
    expect(parseOutcome('Approve it with no fraud reason when both of these hold: ... Keep checking the rest.').decision).toBe('APPROVE');
  });
  it('never-matching fallback keeps the outcome', () => {
    expect(neverMatching(NIGHT0_TEXTS[2]![0])).toEqual({ when: { any: [] }, then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER', freeze: false }, stop: false });
  });
});

describe('crosscheck', () => {
  it('the official Night 0 compiles pass', () => {
    for (const [text, body] of NIGHT0_TEXTS) expect(crosscheck(text, body)).toEqual([]);
  });
  it('catches a wrong number and a missing quoted string', () => {
    const body: Body = { when: { fact: 'f.failed_logins_45m', op: 'gte', value: 3 }, then: { decision: 'HOLD', reason: 'NONE' }, stop: false };
    expect(crosscheck('failed to log in 2 or more times in the 45 minutes before', body)).toEqual(['the number 2 from the text is missing from the rule']);
    expect(crosscheck('the memo contains any of these: "bonus"', body)[0]).toMatch(/"bonus"/);
  });
  it('age bands are not mistaken for numbers', () => {
    const body: Body = { when: { fact: 'event.customer.age_band', op: 'eq', value: '18-25' }, then: { decision: 'HOLD', reason: 'NONE' }, stop: false };
    expect(crosscheck('if the customer is aged 18-25', body)).toEqual([]);
  });
});
