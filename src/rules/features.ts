// Generic feature engine: every f.* keyword is computed from its FeatureDef over the night's history (RL §1.6).
import type { Ev, FactValue } from '../contracts.js';
import { tsMs } from '../time.js';
import { getPath } from '../util.js';
import type { FeatureDef } from './keywords.js';

const scalar = (v: unknown): v is string | number | boolean =>
  typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';

/** history = processed events before ev, in seq order. null = missing. */
export function computeFeature(d: FeatureDef, ev: Ev, history: readonly Ev[]): FactValue {
  const kv = getPath(ev, d.key);
  if (!scalar(kv)) return null;                         // current event lacks the key → missing (even for counts)
  const t = tsMs(ev.ts);
  const from = d.windowMin === undefined ? -Infinity : t - d.windowMin * 60_000;
  const qualifies = (e: Ev) => d.types.includes(e.type) && (!d.filter || d.filter(e));

  const cands: Ev[] = [];
  for (const h of history) {
    if (!qualifies(h)) continue;
    const hk = getPath(h, d.key);
    if (typeof hk !== typeof kv || hk !== kv) continue;  // a past event with no value at the key never counts
    const ht = tsMs(h.ts);
    if (ht < from || ht > t) continue;                   // [t − W, t], both ends included
    cands.push(h);
  }
  if (d.includeCurrent && qualifies(ev)) cands.push(ev);

  const amounts = () => cands.map((e) => e.amount).filter((a): a is number => typeof a === 'number');
  switch (d.agg) {
    case 'count':
      return cands.length;
    case 'sum':
      return amounts().reduce((a, b) => a + b, 0);
    case 'max': {
      const a = amounts();
      return a.length ? Math.max(...a) : null;
    }
    case 'distinct': {
      const seen = new Set<string>();
      for (const e of cands) {
        const v = getPath(e, d.field!);
        if (v !== undefined) seen.add(typeof v + ':' + JSON.stringify(v));   // values of different types differ
      }
      return seen.size;
    }
    case 'latest': {
      const last = cands[cands.length - 1];
      if (!last) return null;
      const v = getPath(last, d.field!);                 // no fall-back to an older event
      return scalar(v) ? v : null;
    }
    case 'minsSince': {
      const last = cands[cands.length - 1];
      return last ? Math.floor((t - tsMs(last.ts)) / 60_000) : null;
    }
  }
}
