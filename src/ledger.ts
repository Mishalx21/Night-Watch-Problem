// Member A — ledger (plan §4). Pure bookkeeping on Session; no I/O, no awaits.
// Every balance here is the AVAILABLE balance: opening + credits − approved debits − open holds.
import type { Ev } from './contracts.js';
import type { Session } from './session.js';

const acct = (s: Session, id: string) => s.accounts.get(id);

/** What account `id` can still spend. 0 for an unknown account (validation prevents that). */
export function available(s: Session, id: string): number {
  return acct(s, id)?.balance ?? 0;
}

/** Money in. Always credited, even into a frozen account (§10.1). */
export function credit(s: Session, id: string, amount: number): void {
  const a = acct(s, id);
  if (a) a.balance += amount;
}

export function debit(s: Session, id: string, amount: number): void {
  const a = acct(s, id);
  if (a) a.balance -= amount;
}

export function isFrozen(s: Session, id: string): boolean {
  return acct(s, id)?.frozen ?? false;
}

/** Frozen for the rest of the night; cannot be undone (§10.5). */
export function freeze(s: Session, id: string): void {
  const a = acct(s, id);
  if (a) a.frozen = true;
}

const isInternal = (ev: Ev) => ev.type === 'TRANSFER' && ev.rail === 'INTERNAL';

/** APPROVE on a money-out event: debit the sender; an INTERNAL transfer credits the receiver at once. */
export function approve(s: Session, ev: Ev): void {
  debit(s, ev.account_id, ev.amount);
  if (isInternal(ev)) credit(s, ev.counterparty.account_id, ev.amount);
}

/** HOLD: reserve the amount (lowers available) and remember the open hold. The receiver is NOT credited yet. */
export function reserve(s: Session, seq: number, ev: Ev): void {
  debit(s, ev.account_id, ev.amount);
  s.holds.set(seq, { accountId: ev.account_id, amount: ev.amount, open: true, ev });
}

/** Hour bucket on the Dhaka clock of the event's ts: 'YYYY-MM-DDTHH' (the date matters across midnight). */
export const holdBucket = (ts: string): string => ts.slice(0, 13);

/**
 * §10.3: true if this hour still has analyst capacity, and counts this HOLD against it.
 * false → the HOLD becomes APPROVE HOLD_CAPACITY_EXCEEDED and uses no capacity.
 * Capacity never comes back during that hour.
 */
export function takeHoldCapacity(s: Session, ts: string): boolean {
  const key = holdBucket(ts);
  const used = s.holdUsage.get(key) ?? 0;
  if (used >= s.config.hold_capacity_per_hour) return false;
  s.holdUsage.set(key, used + 1);
  return true;
}

/**
 * ANALYST_VERDICT (§4.2, PS §10.4). Always ACKed by the caller; this only applies the money effects.
 * - Only events already PROCESSED count (future, pending, given-up, never-seen refs: no effect).
 * - Open hold: FRAUD releases it to the sender; LEGIT captures it (and credits an INTERNAL receiver).
 * - FRAUD on any processed TRANSFER, whatever its decision: its payee becomes confirmed fraud.
 */
export function applyVerdict(s: Session, refSeq: number, verdict: 'FRAUD' | 'LEGIT'): void {
  const ref = s.slots.get(refSeq);
  if (!ref || ref.state !== 'done') return;

  const hold = s.holds.get(refSeq);
  if (hold?.open) {
    if (verdict === 'FRAUD') {
      credit(s, hold.accountId, hold.amount);                              // released
    } else if (isInternal(hold.ev)) {
      credit(s, hold.ev.counterparty.account_id, hold.amount);            // captured; receiver credited now
    }
    hold.open = false;                                                     // a repeated verdict does nothing
  }

  if (verdict === 'FRAUD' && ref.ev.type === 'TRANSFER') {
    s.confirmedFraudPayees.add(ref.ev.counterparty.account_id);
  }
}
