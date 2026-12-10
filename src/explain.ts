// OWNER: member A. Human-readable explanation for money events (PS §8.2). Not scored; must be faithful.
import type { FactValue } from './contracts.js';

const factsText = (facts: Record<string, FactValue>): string => {
  const parts = Object.entries(facts).map(([k, v]) => `${k}=${v === null ? 'null' : String(v)}`);
  return parts.length ? `; facts: ${parts.join(', ')}` : '';
};

export function explainMoneyIn(type: string, account: string, amount: number): string {
  return `APPROVE: ${type} credits ${amount} Taka to ${account}; incoming money is always credited, no rules apply.`;
}

export const explainFrozen = (account: string): string =>
  `DECLINE (ACCOUNT_FROZEN): account ${account} was frozen earlier tonight; every money-out event from it is declined.`;

export const explainFunds = (account: string, avail: number, amount: number): string =>
  `DECLINE (INSUFFICIENT_FUNDS): available balance ${avail} of ${account} is lower than the amount ${amount}.`;

export function explainRules(
  decision: string, reasons: string[], matched: string[], facts: Record<string, FactValue>,
  capacityExceeded: boolean, frozeAccount: string | null,
): string {
  let head: string;
  if (capacityExceeded) {
    head = `APPROVE (HOLD_CAPACITY_EXCEEDED): rules ${matched.join(', ') || '(default)'} said HOLD, but this hour's analyst capacity is used up`;
  } else if (matched.length === 0) {
    head = `${decision} by the ruleset default (${reasons.join(', ')}): no rule matched`;
  } else {
    head = `${decision} by ${matched.join(', ')} (${reasons.join(', ')})`;
  }
  const freeze = frozeAccount ? `; account ${frozeAccount} frozen` : '';
  return `${head}${freeze}${factsText(facts)}.`;
}
