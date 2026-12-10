// OWNER: member A. Processes ONE event, in seq order, for its session (PS §10.2; plan §4).
// Called only by the drain loop in session.ts, so events of one night never interleave.
import { MONEY_IN, MONEY_OUT, type Ev } from './contracts.js';
import {
  applyVerdict, available, creditInternalReceiver, credit, debit, freeze, isFrozen, reserve, takeHoldCapacity,
} from './ledger.js';
import { evaluate } from './rules/index.js';
import type { Resp, Session, Slot } from './session.js';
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
      // The ruleset takes effect NOW, in seq order (decision D7). Its compile started at arrival;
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

/** Step 1: money in is always credited, even into a frozen account. No rules. */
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

  // Step 2: frozen account.
  if (isFrozen(s, acct)) {
    return ok({
      decision: 'DECLINE', reason_codes: ['ACCOUNT_FROZEN'], matched_rules: [], actions: [],
      balance_after: available(s, acct), explanation: explainFrozen(acct),
    });
  }
  // Step 3: funds.
  const availBefore = available(s, acct);
  if (availBefore < amount) {
    return ok({
      decision: 'DECLINE', reason_codes: ['INSUFFICIENT_FUNDS'], matched_rules: [], actions: [],
      balance_after: availBefore, explanation: explainFunds(acct, availBefore, amount),
    });
  }

  // Step 4: rule engine. The only await; nothing else of this night runs meanwhile (drain loop).
  if (!s.rulesetP) throw new Error('no ruleset in force');
  const rs = await s.rulesetP;
  const r = evaluate(rs, ev, {
    history: s.history, availableBalance: availBefore, confirmedFraudPayees: s.confirmedFraudPayees,
  });
  let decision: string = r.decision;
  let reasons = r.reasonCodes;

  // Step 5: hold capacity (applies to a HOLD from the default too).
  let capacityExceeded = false;
  if (decision === 'HOLD' && !takeHoldCapacity(s, ev.ts)) {
    decision = 'APPROVE';
    reasons = ['HOLD_CAPACITY_EXCEEDED'];
    capacityExceeded = true;
  }

  // Step 6: freeze, only when a matched DECLINE rule says so.
  let actions: object[] = [];
  let froze: string | null = null;
  if (decision === 'DECLINE' && r.freeze) {
    freeze(s, acct);
    actions = [{ type: 'FREEZE', account_id: acct }];
    froze = acct;
  }

  // Step 7: apply the money effect.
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
