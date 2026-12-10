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
// Processes one event of a night, in seq order.
// Called only by the drain loop in session.ts, so events of one night never interleave.
import { MONEY_IN, MONEY_OUT, type Ev } from './contracts.js';
import {
  applyVerdict, available, creditInternalReceiver, credit, debit, freeze, isFrozen, reserve, takeHoldCapacity,
} from './ledger.js';
import { evaluate } from './rules/index.js';
import type { Resp, Session, Slot } from './state.js';
import { explainFrozen, explainFunds, explainMoneyIn, explainRules } from './explain.js';

export const ACK = Object.freeze({ decision: 'ACK', reason_codes: ['NONE'], matched_rules: [], actions: [] });
const ok = (body: object): Resp => ({ status: 200, body });

export async function processEvent(s: Session, slot: Slot): Promise<Resp> {
  const ev = slot.ev;
  const resp = await respond(s, slot, ev);
  s.history.push(ev);                     // after computing this event's facts; whatever its decision
  return resp;
}

async function respond(s: Session, slot: Slot, ev: Ev): Promise<Resp> {
  switch (ev.type) {
    case 'SESSION_START':
    case 'RULES_UPDATE':
      // The ruleset takes effect at this seq. Its compile started on arrival;
      // the ACK does not wait for it: only the next money event awaits rulesetP.
      s.rulesetP = slot.compile!;
      return ok(ACK);
    case 'ANALYST_VERDICT':
      applyVerdict(s, ev.ref_seq, ev.verdict);
      return ok(ACK);
  }
  if (MONEY_IN.has(ev.type)) return moneyIn(s, ev);
  if (MONEY_OUT.has(ev.type)) return moneyOut(s, ev);
  return ok(ACK);
}

/** Money in: always credited, even into a frozen account. No rules. */
function moneyIn(s: Session, ev: Ev): Resp {
  credit(s, ev.account_id, ev.amount);
  return ok({
    decision: 'APPROVE', reason_codes: ['NONE'], matched_rules: [], actions: [],
    balance_after: available(s, ev.account_id),
    explanation: explainMoneyIn(ev.type, ev.account_id, ev.amount),
  });
}

async function moneyOut(s: Session, ev: Ev): Promise<Resp> {
  const acct: string = ev.account_id;
  const amount: number = ev.amount;

  // Frozen account.
  if (isFrozen(s, acct)) {
    return ok({
      decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [],
      balance_after: available(s, acct), explanation: explainFrozen(acct),
    });
  }
  // Funds.
  const availBefore = available(s, acct);
  if (availBefore < amount) {
    return ok({
      decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [],
      balance_after: availBefore, explanation: explainFunds(acct, availBefore, amount),
    });
  }

  // Rule engine. The only await; nothing else of this night runs meanwhile (drain loop).
  if (!s.rulesetP) throw new Error('no ruleset in force');
  const rs = await s.rulesetP;
  const r = evaluate(rs, ev, {
    history: s.history, availableBalance: availBefore, confirmedFraudPayees: s.confirmedFraudPayees,
  });
  let decision: string = r.decision;
  let reasons = r.reasonCodes;

  // Hold capacity (also applies to a HOLD from the default).
  let capacityExceeded = false;
  if (decision === 'HOLD' && !takeHoldCapacity(s, ev.ts)) {
    decision = 'APPROVE';
    reasons = ['HOLD_CAPACITY_EXCEEDED'];
    capacityExceeded = true;
  }

  // Freeze, only when a matched DECLINE rule says so.
  let actions: object[] = [];
  let froze: string | null = null;
  if (decision === 'DECLINE' && r.freeze) {
    freeze(s, acct);
    actions = [{ type: 'FREEZE', account_id: acct }];
    froze = acct;
  }

  // Apply the money effect.
  if (decision === 'APPROVE') {
    debit(s, acct, amount);
    creditInternalReceiver(s, ev);
  } else if (decision === 'HOLD') {
    reserve(s, ev.seq, ev);
  }

  return ok({
    decision, reason_codes: reasons, matched_rules: r.matchedRules, actions,
    balance_after: available(s, acct),
    facts: r.facts,
    explanation: explainRules(decision, reasons, r.matchedRules, r.facts, capacityExceeded, froze),
  });
}
