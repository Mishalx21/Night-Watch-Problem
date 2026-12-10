// PUBLIC ENTRY of Member B's rules module (plan §11.1, §11.2). A imports ONLY this file.
import type { CompileRulesetFn } from '../contracts.js';
import { buildRuleset, evaluate, type CompiledRule } from './evaluator.js';

export { evaluate };

type Body = Omit<CompiledRule, 'id' | 'priority'>;

// TEMPORARY: Night 0 rules compiled by hand (RL §1.7), keyed by rule id.
// Replaced by the LLM compiler (B7). Any other rule compiles to a never-matching rule.
const HAND: Record<string, Body> = {
  'R-ATO-02': {
    when: { all: [
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
      { fact: 'counterparty.is_new', op: 'eq', value: true },
      { any: [
        { fact: 'event.amount', op: 'gte', value: 50000 },
        { fact: 'f.out_count_10m', op: 'gte', value: 1 },
      ] },
    ] },
    then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true },
    stop: true,
  },
  'R-ATO-03': {
    when: { all: [
      { fact: 'f.failed_logins_45m', op: 'gte', value: 2 },
      { fact: 'f.mins_since_sim_swap', op: 'lte', value: 60 },
    ] },
    then: { decision: 'HOLD', reason: 'ACCOUNT_TAKEOVER' },
    stop: false,
  },
};

const NEVER: Body = { when: { any: [] }, then: { decision: 'APPROVE', reason: 'NONE' }, stop: false };

export const compileRuleset: CompileRulesetFn = async (rs) =>
  buildRuleset(
    rs.default,
    rs.rules
      .filter((r) => r.enabled)
      .map((r) => ({ id: r.id, priority: r.priority, ...(HAND[r.id] ?? NEVER) })),
  );
