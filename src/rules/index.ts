// Rules engine entry point: the rest of the app imports only from this file.
// Stub: every ruleset evaluates to its default decision, with no matched rules and no facts.
import type { CompileRulesetFn, CompiledRuleset, EvaluateFn, RulesetJson } from '../contracts.js';

interface StubRuleset extends CompiledRuleset { def: RulesetJson['default'] }

export const compileRuleset: CompileRulesetFn = async (rs) =>
  ({ def: rs.default } as unknown as StubRuleset);

export const evaluate: EvaluateFn = (rs) => {
  const def = (rs as StubRuleset).def;
  return { decision: def.decision, reasonCodes: [def.reason], matchedRules: [], freeze: false, facts: {} };
};
