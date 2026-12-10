// OWNER: member A. Money state of one night (PS §10; plan §4).
// Every account stores its AVAILABLE balance: opening + credits − approved debits − open holds.
// All functions are synchronous: no await can interleave between reading and writing a balance.
import type { Ev } from './contracts.js';
import type { Session } from './session.js';

export const available = (s: Session, acct: string): number => s.accounts.get(acct)!.available;
export const isFrozen = (s: Session, acct: string): boolean => s.accounts.get(acct)!.frozen;

export function credit(s: Session, acct: string, amount: number): void {
  s.accounts.get(acct)!.available += amount;            // money in is credited even into a frozen account
}

export function debit(s: Session, acct: string, amount: number): void {
  s.accounts.get(acct)!.available -= amount;
}

export function freeze(s: Session, acct: string): void {
  s.accounts.get(acct)!.frozen = true;                   // for the rest of the night; never undone
}

/** An approved INTERNAL transfer credits the receiving A- account immediately. */
export function creditInternalReceiver(s: Session, ev: Ev): void {
  if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL') credit(s, ev.counterparty.account_id, ev.amount);
}

/** HOLD reserves the amount: it lowers the available balance until an analyst decides. */
export function reserve(s: Session, seq: number, ev: Ev): void {
  debit(s, ev.account_id, ev.amount);
  s.holds.set(seq, { accountId: ev.account_id, amount: ev.amount, open: true, ev });
}

/** Hour bucket on the Dhaka clock of the held event's ts. The date is part of the key (nights cross midnight). */
const bucket = (ts: string): string => ts.slice(0, 13);

/** Takes one unit of this hour's analyst capacity. false = capacity already used up (PS §10.3). */
export function takeHoldCapacity(s: Session, ts: string): boolean {
  const k = bucket(ts);
  const used = s.holdUsage.get(k) ?? 0;
  if (used >= s.config.hold_capacity_per_hour) return false;
  s.holdUsage.set(k, used + 1);
  return true;
}

/**
 * ANALYST_VERDICT (PS §10.4). Only an already-PROCESSED earlier event can be affected.
 * - open HOLD + FRAUD: release the reservation to the sender.
 * - open HOLD + LEGIT: capture it (already reserved); an INTERNAL transfer credits the receiver now.
 * - FRAUD on any processed TRANSFER, whatever its decision: its payee becomes a confirmed fraudster.
 */
export function applyVerdict(s: Session, refSeq: number, verdict: 'FRAUD' | 'LEGIT'): void {
  const slot = s.slots.get(refSeq);
  if (!slot || slot.state !== 'done') return;            // future, pending, given up or never seen
  const hold = s.holds.get(refSeq);
  if (hold?.open) {
    hold.open = false;
    if (verdict === 'FRAUD') credit(s, hold.accountId, hold.amount);
    else creditInternalReceiver(s, hold.ev);
  }
  if (verdict === 'FRAUD' && slot.ev.type === 'TRANSFER') {
    s.confirmedFraudPayees.add(slot.ev.counterparty.account_id);
  }
}
