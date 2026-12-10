// OWNER: member B. Public entry of the rules engine; member A imports ONLY from this file.
// S0 STUB: every ruleset evaluates to its default decision, with no matched rules and no facts.
// B replaces the implementations behind these two exports; the signatures stay as in contracts.ts.
import type { CompileRulesetFn, CompiledRuleset, EvaluateFn, RulesetJson } from '../contracts.js';

interface StubRuleset extends CompiledRuleset { def: RulesetJson['default'] }

export const compileRuleset: CompileRulesetFn = async (rs) =>
  ({ def: rs.default } as unknown as StubRuleset);

export const evaluate: EvaluateFn = (rs) => {
  const def = (rs as StubRuleset).def;
  return { decision: def.decision, reasonCodes: [def.reason], matchedRules: [], freeze: false, facts: {} };
};
