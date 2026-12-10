// Member A — processEvent (plan §4.1, PS §10.2). Runs inside the session's drain loop, one event at a time.
// The ONLY await is waiting for the ruleset at step 4; everything that reads or writes money is synchronous.
import type { CompiledRuleset, Decision, Ev, EvaluateFn, FactValue, RuleResult } from './contracts.js';
import { MONEY_IN, MONEY_OUT } from './contracts.js';
import { explainFrozen, explainFunds, explainMoneyIn, explainRules } from './explain.js';
import { applyVerdict, approve, available, credit, freeze, isFrozen, reserve, takeHoldCapacity } from './ledger.js';
import { evaluate as realEvaluate } from './rules/index.js';
import type { HttpResult, ProcessFn, Session, Slot } from './session.js';

const log = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);

export const ACK = (): HttpResult => ({
  status: 200,
  body: { decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] },
});

interface MoneyBody {
  decision: Decision;
  reason_codes: string[];
  matched_rules: string[];
  actions: { type: 'FREEZE'; account_id: string }[];
  balance_after: number;
  facts?: Record<string, FactValue>;
  explanation: string;
}
const ok = (body: MoneyBody): HttpResult => ({ status: 200, body });

const DECISIONS: ReadonlySet<string> = new Set(['APPROVE', 'HOLD', 'DECLINE']);

/** The ruleset default as a RuleResult (used if the ruleset or evaluate() is unusable — defensive). */
function defaultResult(s: Session): RuleResult {
  const def = s.rulesJson?.default ?? { decision: 'APPROVE', reason: 'NONE' };
  return { decision: def.decision, reasonCodes: [def.reason], matchedRules: [], freeze: false, facts: {} };
}

/** Build processEvent around an evaluate() implementation (tests inject a fake one). */
export function createProcessEvent(evaluate: EvaluateFn): ProcessFn {
  function runRules(s: Session, rs: CompiledRuleset | null, ev: Ev, availableBefore: number): RuleResult {
    if (!rs) return defaultResult(s);
    try {
      const r = evaluate(rs, ev, {
        history: s.history,
        availableBalance: availableBefore,
        confirmedFraudPayees: s.confirmedFraudPayees,
      });
      if (!r || !DECISIONS.has(r.decision) || !Array.isArray(r.reasonCodes) || !Array.isArray(r.matchedRules)) {
        log(`evaluate returned a bad result (session ${s.id}, seq ${ev.seq})`, r);
        return defaultResult(s);
      }
      return { ...r, facts: r.facts ?? {} };
    } catch (e) {
      log(`evaluate threw (session ${s.id}, seq ${ev.seq})`, e);
      return defaultResult(s);
    }
  }

  async function moneyOut(s: Session, ev: Ev): Promise<HttpResult> {
    const acct: string = ev.account_id;
    // 2. frozen
    if (isFrozen(s, acct)) {
      return ok({
        decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [],
        balance_after: available(s, acct), explanation: explainFrozen(ev),
      });
    }
    // 3. funds (equal is fine)
    const before = available(s, acct);
    if (before < ev.amount) {
      return ok({
        decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [],
        balance_after: before, explanation: explainFunds(ev, before),
      });
    }
    // 4. rule engine. The drain loop is serial per session, so nothing else touches this session while we wait.
    const rs = s.rulesetP ? await s.rulesetP : null;
    const r = runRules(s, rs, ev, before);
    let decision = r.decision;
    let reasons = r.reasonCodes;
    // 5. hold capacity (applies to a default HOLD too)
    let capacityExceeded = false;
    if (decision === 'HOLD' && !takeHoldCapacity(s, ev.ts)) {
      decision = 'APPROVE';
      reasons = ['HOLD_CAPACITY_EXCEEDED'];
      capacityExceeded = true;
    }
    // 6. freeze: final DECLINE and a matched DECLINE rule said freeze (a default DECLINE never freezes)
    const actions: MoneyBody['actions'] = [];
    const froze = decision === 'DECLINE' && r.freeze && r.matchedRules.length > 0;
    if (froze) {
      freeze(s, acct);
      actions.push({ type: 'FREEZE', account_id: acct });
    }
    // 7. apply
    if (decision === 'APPROVE') approve(s, ev);
    else if (decision === 'HOLD') reserve(s, ev.seq, ev);
    return ok({
      decision, reason_codes: reasons, matched_rules: r.matchedRules, actions,
      balance_after: available(s, acct), facts: r.facts,
      explanation: explainRules({
        decision, reasonCodes: reasons, matchedRules: r.matchedRules, facts: r.facts, capacityExceeded, froze,
      }),
    });
  }

  async function process(s: Session, slot: Slot): Promise<HttpResult> {
    const ev = slot.ev;
    if (MONEY_IN.has(ev.type)) {
      // 1. money in: always credited, even into a frozen account. No rules.
      credit(s, ev.account_id, ev.amount);
      const bal = available(s, ev.account_id);
      return ok({
        decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [],
        balance_after: bal, explanation: explainMoneyIn(ev, bal),
      });
    }
    if (MONEY_OUT.has(ev.type)) return moneyOut(s, ev);

    // non-money events: always ACK
    if (ev.type === 'SESSION_START' || ev.type === 'RULES_UPDATE') {
      s.rulesetP = slot.compile ?? null;          // D7: takes effect now, in seq order
      s.rulesJson = slot.rules ?? null;
    } else if (ev.type === 'ANALYST_VERDICT') {
      applyVerdict(s, ev.ref_seq, ev.verdict);
    }
    return ACK();
  }

  return async (s, slot) => {
    const resp = await process(s, slot);
    s.history.push(slot.ev);                      // after its own facts were computed (§5.1)
    return resp;
  };
}

export const processEvent: ProcessFn = createProcessEvent(realEvaluate);
