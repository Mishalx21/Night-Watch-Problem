// Built-in facts: account.*, txn.*, counterparty.* (RL §1.5). undefined = missing.
import type { Ev, EvalContext } from '../contracts.js';
import { dhakaDate, dhakaHour, tsMs } from '../time.js';

const MS_PER_DAY = 86_400_000;

export function builtinFact(name: string, ev: Ev, ctx: EvalContext): unknown {
  switch (name) {
    case 'account.balance':
      return ctx.availableBalance;
    case 'txn.hour':
      return dhakaHour(ev.ts);
    case 'txn.geo_is_home':
      return typeof ev.geo === 'string' ? ev.geo === ev.customer?.home_geo : undefined;
    case 'txn.amount_pct_of_monthly_avg': {
      if (typeof ev.amount !== 'number') return undefined;
      const avg = typeof ev.customer?.avg_monthly_out === 'number' ? ev.customer.avg_monthly_out : 0;
      const div = Math.max(1, avg);
      const prod = ev.amount * 100;
      return Number.isSafeInteger(prod) ? Math.floor(prod / div) : Number((BigInt(ev.amount) * 100n) / BigInt(div));
    }
  }

  if (ev.type !== 'TRANSFER' || !ev.counterparty) return undefined;   // counterparty.* are TRANSFER only
  const cp = ev.counterparty;
  switch (name) {
    case 'counterparty.is_new':
      return cp.first_seen === null;
    case 'counterparty.first_seen_days':
      if (cp.first_seen === null || typeof cp.first_seen !== 'string') return undefined;
      return (Date.parse(dhakaDate(ev.ts) + 'T00:00:00Z') - Date.parse(cp.first_seen + 'T00:00:00Z')) / MS_PER_DAY;
    case 'counterparty.confirmed_fraud':
      return ctx.confirmedFraudPayees.has(cp.account_id);
    case 'counterparty.mins_since_beneficiary_add': {
      const t = tsMs(ev.ts);
      for (let i = ctx.history.length - 1; i >= 0; i--) {
        const h = ctx.history[i]!;
        if (h.type === 'BENEFICIARY_ADD' && h.customer?.id === ev.customer?.id && h.beneficiary?.account_id === cp.account_id) {
          return Math.floor((t - tsMs(h.ts)) / 60_000);
        }
      }
      return undefined;
    }
  }
  return undefined;
}
