// Checks the model's JSON answer and repairs it: structure, loose outcome words, look-alike feature names.
import type { Decision } from '../contracts.js';
import type { Cond } from './conditions.js';
import type { CompiledRule } from './evaluator.js';

export type Body = Omit<CompiledRule, 'id' | 'priority'>;

const OPS = new Set(['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'in', 'not_in', 'contains_any', 'is_missing']);
const LIST_OPS = new Set(['in', 'not_in', 'contains_any']);
const NUM_OPS = new Set(['gt', 'gte', 'lt', 'lte']);
export const DECISIONS = new Set<Decision>(['APPROVE', 'HOLD', 'DECLINE']);
export const REASONS = new Set(['ACCOUNT_TAKEOVER', 'MULE_ACTIVITY', 'SOCIAL_ENGINEERING_SCAM', 'CARD_TESTING', 'DORMANT_REACTIVATION', 'NONE']);
const MAX_DEPTH = 8;

/** The window decides the keyword among look-alike features. */
export function remapFact(name: string): string {
  let m = /^f\.out_(?:count|cnt)_(\d+)m$/.exec(name);
  if (m) {
    const n = Number(m[1]);
    if (n === 60) return 'f.out_cnt_60m';
    if ([10, 15, 20, 25, 30].includes(n)) return `f.out_count_${n}m`;
    return `f.out_count_${n}m`;                                   // undefined window → stays undefined
  }
  m = /^f\.failed(?:_logins)?_(\d+)m$/.exec(name);
  if (m) {
    const n = Number(m[1]);
    if (n === 25) return 'f.failed_25m';
    return `f.failed_logins_${n}m`;
  }
  m = /^f\.card_(?:cnt_|count_|txn_)?(\d+)m$/.exec(name);
  if (m) {
    const byWindow: Record<number, string> = { 5: 'f.card_cnt_5m', 10: 'f.card_count_10m', 15: 'f.card_txn_15m', 30: 'f.card_30m' };
    return byWindow[Number(m[1])] ?? name;
  }
  return name;
}

function cond(x: unknown, depth: number, problems: string[]): Cond | null {
  if (depth > MAX_DEPTH) { problems.push('condition nested too deeply'); return null; }
  if (x === null || typeof x !== 'object' || Array.isArray(x)) { problems.push(`not a condition object: ${JSON.stringify(x)}`); return null; }
  const o = x as Record<string, unknown>;
  if ('all' in o || 'any' in o) {
    const k = 'all' in o ? 'all' : 'any';
    const arr = o[k];
    if (!Array.isArray(arr)) { problems.push(`"${k}" must be an array`); return null; }
    const kids = arr.map((c) => cond(c, depth + 1, problems));
    if (kids.some((c) => c === null)) return null;
    if (kids.length === 1) return kids[0]!;                       // all[c] ≡ any[c] ≡ c
    return k === 'all' ? { all: kids as Cond[] } : { any: kids as Cond[] };
  }
  if ('not' in o) {
    const kid = cond(o.not, depth + 1, problems);
    return kid ? { not: kid } : null;
  }
  if (typeof o.fact !== 'string' || !o.fact) { problems.push(`leaf without a "fact" name: ${JSON.stringify(o)}`); return null; }
  if (typeof o.op !== 'string' || !OPS.has(o.op)) { problems.push(`unknown operator ${JSON.stringify(o.op)}`); return null; }
  const fact = remapFact(o.fact.trim());
  if (o.op === 'is_missing') return { fact, op: 'is_missing' };
  if (!('value' in o)) { problems.push(`operator ${o.op} on ${fact} has no "value"`); return null; }
  if (LIST_OPS.has(o.op) && !Array.isArray(o.value)) { problems.push(`operator ${o.op} needs an array value`); return null; }
  if (o.op === 'contains_any' && !(o.value as unknown[]).every((v) => typeof v === 'string')) {
    problems.push('contains_any needs an array of strings'); return null;
  }
  if (NUM_OPS.has(o.op) && typeof o.value !== 'number') { problems.push(`operator ${o.op} needs a number value`); return null; }
  return { fact, op: o.op, value: o.value };
}

/** Parse + validate the model's text. Returns the rule body or the list of problems. */
export function normalize(text: string): { ok: true; body: Body } | { ok: false; problems: string[] } {
  let raw: unknown;
  try {
    const t = text.replace(/<think>[\s\S]*?<\/think>/gi, '');          // reasoning models may prepend thoughts
    const a = t.indexOf('{'), b = t.lastIndexOf('}');
    raw = JSON.parse(a >= 0 && b > a ? t.slice(a, b + 1) : t);
  } catch {
    return { ok: false, problems: ['the answer is not valid JSON'] };
  }
  if (Array.isArray(raw) && raw.length === 1) raw = raw[0];
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { ok: false, problems: ['the answer must be one JSON object'] };
  const o = raw as Record<string, any>;
  const problems: string[] = [];
  const when = cond(o.when, 1, problems);
  const then = o.then ?? {};
  // Accept loose wording ("hold_for_analysts", "account takeover"); the outcome is re-read from the text anyway.
  const up = (v: unknown) => (typeof v === 'string' ? v.toUpperCase().replace(/[^A-Z]+/g, '_') : v);
  const d0 = up(then.decision);
  const decision: any = typeof d0 === 'string' ? (['DECLINE', 'HOLD', 'APPROVE'].find((x) => d0.includes(x)) ?? d0) : d0;
  const r0 = up(then.reason);
  const reason: any = typeof r0 === 'string' ? ([...REASONS].find((x) => r0.includes(x)) ?? r0) : r0;
  if (!DECISIONS.has(decision)) problems.push(`then.decision must be APPROVE, HOLD or DECLINE (got ${JSON.stringify(then.decision)})`);
  if (!REASONS.has(reason)) problems.push(`then.reason must be one of ${[...REASONS].join(', ')} (got ${JSON.stringify(then.reason)})`);
  if (typeof o.stop !== 'boolean') problems.push('"stop" must be true or false');
  if (!when || problems.length) return { ok: false, problems };
  return {
    ok: true,
    body: { when, then: { decision, reason, freeze: decision === 'DECLINE' && then.freeze === true }, stop: o.stop },
  };
}
