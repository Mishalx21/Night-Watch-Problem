// evaluate(): runs the compiled rules on one event and returns decision, reasons, matches and facts (RL §1.1–1.3).
import type { CompiledRuleset, Decision, EvaluateFn, FactValue, RulesetJson } from '../contracts.js';
import { getPath } from '../util.js';
import { evalCond, type Cond } from './conditions.js';
import { builtinFact } from './facts.js';
import { computeFeature } from './features.js';
import { BUILTIN_FACTS, FEATURE_BY_NAME, isTableKeyword } from './keywords.js';

export interface CompiledRule {
  id: string;
  priority: number;
  when: Cond;
  then: { decision: Decision; reason: string; freeze?: boolean };
  stop: boolean;
}

export interface Ruleset extends CompiledRuleset {
  def: RulesetJson['default'];
  rules: CompiledRule[];          // enabled only, in evaluation order
  factNames: string[];            // table keywords read by any enabled rule (§5.6)
}

/** Code-point order (JS `<` compares UTF-16 code units, which differs for astral characters). */
export function cmpCodePoint(a: string, b: string): number {
  const A = Array.from(a);
  const B = Array.from(b);
  for (let i = 0; i < Math.min(A.length, B.length); i++) {
    const d = A[i]!.codePointAt(0)! - B[i]!.codePointAt(0)!;
    if (d) return d;
  }
  return A.length - B.length;
}

function collectFacts(c: Cond, out: Set<string>): void {
  if ('all' in c) c.all.forEach((x) => collectFacts(x, out));
  else if ('any' in c) c.any.forEach((x) => collectFacts(x, out));
  else if ('not' in c) collectFacts(c.not, out);
  else if (isTableKeyword(c.fact)) out.add(c.fact);       // event.* and undefined names are not reported
}

/** `rules` must be the ENABLED rules only. */
export function buildRuleset(def: RulesetJson['default'], rules: CompiledRule[]): Ruleset {
  const sorted = [...rules].sort((a, b) => a.priority - b.priority || cmpCodePoint(a.id, b.id));
  const names = new Set<string>();
  for (const r of sorted) collectFacts(r.when, names);
  return { __brand: 'CompiledRuleset', def, rules: sorted, factNames: [...names] } as Ruleset;
}

/** How matched decisions combine. 'severity' = most severe wins; 'first' = first matched rule's decision. */
const COMBINE = 'severity' as 'severity' | 'first';
const SEV: Record<Decision, number> = { APPROVE: 0, HOLD: 1, DECLINE: 2 };

export const evaluate: EvaluateFn = (rsIn, ev, ctx) => {
  const rs = rsIn as Ruleset;
  const cache = new Map<string, unknown>();
  const getFact = (n: string): unknown => {
    if (cache.has(n)) return cache.get(n);
    let v: unknown;
    if (n.startsWith('event.')) v = getPath(ev, n.slice('event.'.length));
    else if (BUILTIN_FACTS.has(n)) v = builtinFact(n, ev, ctx);
    else {
      const d = FEATURE_BY_NAME.get(n);
      v = d ? computeFeature(d, ev, ctx.history) : undefined;   // undefined keyword → missing, never computed
    }
    cache.set(n, v);
    return v;
  };

  const matched: CompiledRule[] = [];
  for (const r of rs.rules) {
    if (evalCond(r.when, getFact)) {
      matched.push(r);
      if (r.stop) break;
    }
  }

  // facts of every enabled rule, even ones a stop rule skipped (Night 0 confirms)
  const facts: Record<string, FactValue> = {};
  for (const n of rs.factNames) {
    const v = getFact(n);
    facts[n] = v === undefined ? null : (v as FactValue);
  }

  if (matched.length === 0) {
    return { decision: rs.def.decision, reasonCodes: [rs.def.reason], matchedRules: [], freeze: false, facts };
  }

  const decision: Decision = COMBINE === 'first'
    ? matched[0]!.then.decision
    : matched.reduce<Decision>((d, r) => (SEV[r.then.decision] > SEV[d] ? r.then.decision : d), 'APPROVE');

  // Organizer clarification: reasons come ONLY from matched rules whose decision is the winning one,
  // in evaluation order, de-duplicated; NONE dropped if a real reason exists.
  let reasons = [...new Set(matched.filter((r) => r.then.decision === decision).map((r) => r.then.reason))];
  if (reasons.some((x) => x !== 'NONE')) reasons = reasons.filter((x) => x !== 'NONE');

  return {
    decision,
    reasonCodes: reasons.length ? reasons : ['NONE'],
    matchedRules: matched.map((r) => r.id),
    freeze: matched.some((r) => r.then.decision === 'DECLINE' && r.then.freeze === true),
    facts,
  };
};
