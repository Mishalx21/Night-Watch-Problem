// SHARED, FROZEN after S0 (plan §8).

/** A whole number JS represents exactly (rejects 1.5, '3', true, 1e300, NaN). */
export const isSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * Value at a dotted path, e.g. 'customer.id'.
 * undefined when any segment is absent, the value is null, or the path goes through or ends at an array
 * (array elements cannot be addressed, RL §1.5).
 */
export function getPath(o: unknown, path: string): unknown {
  let cur: any = o;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) {
      return undefined;
    }
    cur = cur[k];
  }
  return cur === null || Array.isArray(cur) ? undefined : cur;
}

/** JSON with object keys sorted recursively (arrays keep their order). Same data → same string. */
export function stableStringify(v: unknown): string {
  if (v === null || typeof v !== 'object') {
    const s = JSON.stringify(v);
    return s === undefined ? 'null' : s;
  }
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  const obj = v as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}
