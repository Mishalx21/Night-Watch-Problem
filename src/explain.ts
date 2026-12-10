// Member A — explanation strings (plan §4.3). Required on every money event; not scored.
import type { Ev, FactValue } from './contracts.js';

const fmt = (v: FactValue) => (v === null ? 'missing' : typeof v === 'string' ? JSON.stringify(v) : String(v));

export function explainMoneyIn(ev: Ev, balanceAfter: number): string {
  return `APPROVE: ${ev.type} of ${ev.amount} credited to ${ev.account_id}; rules are not evaluated on money in; balance now ${balanceAfter}.`;
}

export function explainFrozen(ev: Ev): string {
  return `DECLINE (ACCOUNT_FROZEN): account ${ev.account_id} is frozen; rules were not evaluated.`;
}

export function explainFunds(ev: Ev, availableBefore: number): string {
  return `DECLINE (INSUFFICIENT_FUNDS): amount ${ev.amount} exceeds the available balance ${availableBefore} of ${ev.account_id}; rules were not evaluated.`;
}

/** e.g. "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true." */
export function explainRules(r: {
  decision: string;
  reasonCodes: string[];
  matchedRules: string[];
  facts: Record<string, FactValue>;
  capacityExceeded: boolean;
  froze: boolean;
}): string {
  const head = r.matchedRules.length
    ? `${r.decision} by ${r.matchedRules.join(', ')} (${r.reasonCodes.join(', ')})`
    : `${r.decision} by the ruleset default (${r.reasonCodes.join(', ')}): no rule matched`;
  const facts = Object.entries(r.facts).map(([k, v]) => `${k}=${fmt(v)}`).join(', ');
  let s = head + (facts ? `; facts: ${facts}` : '');
  if (r.capacityExceeded) s += '; the rules said HOLD but this hour\'s analyst capacity was used up, so it was approved';
  if (r.froze) s += '; the account is now frozen';
  return s + '.';
}
