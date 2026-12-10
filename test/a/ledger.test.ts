import { describe, expect, it } from 'vitest';
import type { Ev } from '../../src/contracts.js';
import {
  applyVerdict, approve, available, credit, freeze, holdBucket, isFrozen, reserve, takeHoldCapacity,
} from '../../src/ledger.js';
import { newSession, type Session } from '../../src/session.js';

function session(cap = 2): Session {
  return newSession({
    session_id: 'S', seq: 1, type: 'SESSION_START', ts: '2026-12-10T22:30:00+06:00', received_at: '2026-12-10T22:30:00+06:00',
    config: {
      night_start: '2026-12-10T22:30:00+06:00', night_end: '2026-12-11T04:00:00+06:00',
      hold_capacity_per_hour: cap, gap_timeout_ms: 1500,
      accounts: [
        { account_id: 'A-1', customer_id: 'C-1', balance: 1000 },
        { account_id: 'A-2', customer_id: 'C-2', balance: 50 },
      ],
      rules: { version: 'R', default: { decision: 'APPROVE', reason: 'NONE' }, rules: [] },
    },
  } as Ev);
}

let nextSeq = 10;
function transfer(extra: Record<string, unknown> = {}): Ev {
  return {
    session_id: 'S', seq: nextSeq++, type: 'TRANSFER', ts: '2026-12-10T23:00:00+06:00',
    account_id: 'A-1', amount: 100, rail: 'NPSB',
    counterparty: { account_id: 'X-9', bank: 'B', name: 'N', first_seen: null }, ...extra,
  } as Ev;
}
const internal = (extra: Record<string, unknown> = {}) =>
  transfer({ rail: 'INTERNAL', counterparty: { account_id: 'A-2', bank: 'BCB', name: 'N', first_seen: null }, ...extra });

/** Mark an event as processed (what the drain loop does), so verdicts can see it. */
function processed(s: Session, ev: Ev): Ev {
  s.slots.set(ev.seq, {
    seq: ev.seq, ev, canonical: '', state: 'done',
    done: { promise: Promise.resolve({ status: 200, body: {} }), resolve: () => {} },
  });
  return ev;
}

describe('balances', () => {
  it('opening balances come from config', () => {
    const s = session();
    expect(available(s, 'A-1')).toBe(1000);
    expect(available(s, 'A-2')).toBe(50);
  });
  it('money in is credited even into a frozen account (§13 #34)', () => {
    const s = session();
    freeze(s, 'A-1');
    credit(s, 'A-1', 500);
    expect(available(s, 'A-1')).toBe(1500);
    expect(isFrozen(s, 'A-1')).toBe(true);
  });
  it('a freeze cannot be undone and is per account', () => {
    const s = session();
    freeze(s, 'A-1'); freeze(s, 'A-1');
    expect(isFrozen(s, 'A-1')).toBe(true);
    expect(isFrozen(s, 'A-2')).toBe(false);
  });
  it('approve debits the sender; an external payee gets nothing', () => {
    const s = session();
    approve(s, transfer());
    expect(available(s, 'A-1')).toBe(900);
    expect(available(s, 'A-2')).toBe(50);
  });
  it('approve of an INTERNAL transfer credits the receiver at once, even if frozen (§13 #38)', () => {
    const s = session();
    freeze(s, 'A-2');
    approve(s, internal());
    expect(available(s, 'A-1')).toBe(900);
    expect(available(s, 'A-2')).toBe(150);
  });
  it('spending exactly the available balance leaves 0 (§13 #35)', () => {
    const s = session();
    approve(s, transfer({ amount: 1000 }));
    expect(available(s, 'A-1')).toBe(0);
  });
});

describe('holds and capacity', () => {
  it('reserve lowers available and records an open hold; receiver not credited', () => {
    const s = session();
    const ev = internal();
    reserve(s, ev.seq, ev);
    expect(available(s, 'A-1')).toBe(900);
    expect(available(s, 'A-2')).toBe(50);
    expect(s.holds.get(ev.seq)).toMatchObject({ accountId: 'A-1', amount: 100, open: true });
  });
  it('capacity per hour: N holds fit, the N+1th does not (§13 #36)', () => {
    const s = session(2);
    const ts = '2026-12-10T23:10:00+06:00';
    expect(takeHoldCapacity(s, ts)).toBe(true);
    expect(takeHoldCapacity(s, '2026-12-10T23:59:59+06:00')).toBe(true);
    expect(takeHoldCapacity(s, ts)).toBe(false);
    expect(takeHoldCapacity(s, ts)).toBe(false);   // a refusal uses no capacity, and none comes back
    expect(s.holdUsage.get('2026-12-10T23')).toBe(2);
  });
  it('a new hour has fresh capacity; the bucket includes the date across midnight (§13 #37)', () => {
    const s = session(1);
    expect(takeHoldCapacity(s, '2026-12-10T23:30:00+06:00')).toBe(true);
    expect(takeHoldCapacity(s, '2026-12-11T00:05:00+06:00')).toBe(true);
    expect(takeHoldCapacity(s, '2026-12-11T00:50:00+06:00')).toBe(false);
    expect(holdBucket('2026-12-11T00:05:00+06:00')).toBe('2026-12-11T00');
  });
  it('capacity 0: no HOLD ever fits', () => {
    const s = session(0);
    expect(takeHoldCapacity(s, '2026-12-10T23:00:00+06:00')).toBe(false);
  });
  it('resolving a hold does not give capacity back', () => {
    const s = session(1);
    const ev = processed(s, transfer());
    expect(takeHoldCapacity(s, ev.ts)).toBe(true);
    reserve(s, ev.seq, ev);
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(takeHoldCapacity(s, ev.ts)).toBe(false);
  });
});

describe('analyst verdicts', () => {
  it('FRAUD on an open hold releases the money (§13 #40)', () => {
    const s = session();
    const ev = processed(s, transfer());
    reserve(s, ev.seq, ev);
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(available(s, 'A-1')).toBe(1000);
    expect(s.holds.get(ev.seq)!.open).toBe(false);
  });
  it('LEGIT on an open hold captures it: available unchanged', () => {
    const s = session();
    const ev = processed(s, transfer());
    reserve(s, ev.seq, ev);
    applyVerdict(s, ev.seq, 'LEGIT');
    expect(available(s, 'A-1')).toBe(900);
    expect(s.holds.get(ev.seq)!.open).toBe(false);
  });
  it('LEGIT on an INTERNAL hold credits the receiver then (§13 #39)', () => {
    const s = session();
    const ev = processed(s, internal());
    reserve(s, ev.seq, ev);
    expect(available(s, 'A-2')).toBe(50);
    applyVerdict(s, ev.seq, 'LEGIT');
    expect(available(s, 'A-1')).toBe(900);
    expect(available(s, 'A-2')).toBe(150);
  });
  it('FRAUD on an INTERNAL hold: sender refunded, receiver never credited', () => {
    const s = session();
    const ev = processed(s, internal());
    reserve(s, ev.seq, ev);
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(available(s, 'A-1')).toBe(1000);
    expect(available(s, 'A-2')).toBe(50);
  });
  it('a repeated verdict does nothing more to money (§13 #41)', () => {
    const s = session();
    const ev = processed(s, internal());
    reserve(s, ev.seq, ev);
    applyVerdict(s, ev.seq, 'LEGIT');
    applyVerdict(s, ev.seq, 'LEGIT');
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(available(s, 'A-1')).toBe(900);
    expect(available(s, 'A-2')).toBe(150);
  });
  it('FRAUD on a frozen account\'s hold still releases it', () => {
    const s = session();
    const ev = processed(s, transfer());
    reserve(s, ev.seq, ev);
    freeze(s, 'A-1');
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(available(s, 'A-1')).toBe(1000);
  });
  it('verdict on a non-HOLD (approved) event: no money effect (§13 #42)', () => {
    const s = session();
    const ev = processed(s, transfer());
    approve(s, ev);
    applyVerdict(s, ev.seq, 'LEGIT');
    expect(available(s, 'A-1')).toBe(900);
  });
  it('verdict on a future / never-seen / given-up seq: no effect at all (§13 #42)', () => {
    const s = session();
    const pending = transfer();
    s.slots.set(pending.seq, {
      seq: pending.seq, ev: pending, canonical: '', state: 'pending',
      done: { promise: new Promise(() => {}), resolve: () => {} },
    });
    s.givenUp.add(999);
    for (const ref of [pending.seq, 999, 12345]) applyVerdict(s, ref, 'FRAUD');
    expect(available(s, 'A-1')).toBe(1000);
    expect(s.confirmedFraudPayees.size).toBe(0);
  });
  it('verdict on a non-money event: no effect', () => {
    const s = session();
    const login = processed(s, { session_id: 'S', seq: nextSeq++, type: 'LOGIN', ts: '2026-12-10T23:00:00+06:00' } as Ev);
    applyVerdict(s, login.seq, 'FRAUD');
    expect(s.confirmedFraudPayees.size).toBe(0);
    expect(available(s, 'A-1')).toBe(1000);
  });
});

describe('confirmed fraud payees', () => {
  it('FRAUD on an APPROVED transfer marks its payee (§13 #43)', () => {
    const s = session();
    const ev = processed(s, transfer());
    approve(s, ev);
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(s.confirmedFraudPayees.has('X-9')).toBe(true);
    expect(available(s, 'A-1')).toBe(900);            // approved money is not returned
  });
  it('FRAUD on a DECLINED transfer (nothing in the ledger) still marks its payee', () => {
    const s = session();
    const ev = processed(s, transfer({ counterparty: { account_id: 'X-77', bank: 'B', name: 'N', first_seen: null } }));
    applyVerdict(s, ev.seq, 'FRAUD');
    expect(s.confirmedFraudPayees.has('X-77')).toBe(true);
  });
  it('LEGIT never marks a payee, and does not unmark one', () => {
    const s = session();
    const a = processed(s, transfer());
    const b = processed(s, transfer());
    applyVerdict(s, a.seq, 'LEGIT');
    expect(s.confirmedFraudPayees.size).toBe(0);
    applyVerdict(s, b.seq, 'FRAUD');
    applyVerdict(s, a.seq, 'LEGIT');
    expect(s.confirmedFraudPayees.has('X-9')).toBe(true);
  });
  it('FRAUD on a non-TRANSFER money event does not mark anything', () => {
    const s = session();
    const cash = processed(s, { session_id: 'S', seq: nextSeq++, type: 'MFS_CASHOUT', ts: '2026-12-10T23:00:00+06:00', account_id: 'A-1', amount: 10 } as Ev);
    reserve(s, cash.seq, cash);
    applyVerdict(s, cash.seq, 'FRAUD');
    expect(s.confirmedFraudPayees.size).toBe(0);
    expect(available(s, 'A-1')).toBe(1000);
  });
});
