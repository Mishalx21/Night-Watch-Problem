// Member B — conditions and operators (RL §1.3, §1.4). Every condition is true or false; nothing throws.

export type Cond =
  | { fact: string; op: string; value?: unknown }
  | { all: Cond[] }
  | { any: Cond[] }
  | { not: Cond };

const present = (v: unknown) => v !== undefined && v !== null;
const scalar = (v: unknown) => typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean';
const same = (a: unknown, b: unknown) => scalar(a) && scalar(b) && typeof a === typeof b && a === b;
const norm = (s: string) => s.normalize('NFC').toLowerCase();
const nums = (a: unknown, b: unknown): [number, number] | null =>
  typeof a === 'number' && typeof b === 'number' ? [a, b] : null;

/** getFact returns undefined (or null) for a missing fact. */
export function evalCond(c: Cond, getFact: (name: string) => unknown): boolean {
  try {
    if ('all' in c) return Array.isArray(c.all) && c.all.every((x) => evalCond(x, getFact));
    if ('any' in c) return Array.isArray(c.any) && c.any.some((x) => evalCond(x, getFact));
    if ('not' in c) return !evalCond(c.not, getFact);
    const v = getFact(c.fact);
    const val = c.value;
    if (c.op === 'is_missing') return !present(v);
    if (!present(v)) return false;          // missing / null → false for EVERY other operator (neq, not_in too)
    switch (c.op) {
      case 'eq': return same(v, val);
      case 'neq': return scalar(v) && scalar(val) && typeof v === typeof val && v !== val;
      case 'gt': { const p = nums(v, val); return p !== null && p[0] > p[1]; }
      case 'gte': { const p = nums(v, val); return p !== null && p[0] >= p[1]; }
      case 'lt': { const p = nums(v, val); return p !== null && p[0] < p[1]; }
      case 'lte': { const p = nums(v, val); return p !== null && p[0] <= p[1]; }
      case 'in': return Array.isArray(val) && scalar(v) && val.some((x) => same(v, x));
      case 'not_in': return Array.isArray(val) && scalar(v) && !val.some((x) => same(v, x));
      case 'contains_any':
        return typeof v === 'string' && Array.isArray(val) &&
          val.some((x) => typeof x === 'string' && norm(v).includes(norm(x)));
      default: return false;
    }
  } catch {
    return false;
  }
}
