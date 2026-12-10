// SHARED, FROZEN after S0 (plan §8).

/** A whole number JS represents exactly (rejects 1.5, '3', true, 1e300, NaN). */
export const isSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

/**
 * Value at a dotted path, e.g. 'customer.id'.
 * undefined when any segment is absent, the value is null, or the path goes through or ends at an array
 * (array elements cannot be addressed, RL §1.5).
export const isSafeInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v);

export const isPlainObject = (v: unknown): v is Record<string, any> =>
  v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Value at a dotted path, or undefined when a segment is absent, the value is null,
 * or the path would step into / end on an array (array elements cannot be addressed).
 * Only own properties count, so "constructor" or "__proto__" never resolve.
 */
export function getPath(o: unknown, path: string): unknown {
  let cur: any = o;
  for (const k of path.split('.')) {
    if (cur === null || typeof cur !== 'object' || Array.isArray(cur) || !Object.prototype.hasOwnProperty.call(cur, k)) {
      return undefined;
    }
    if (!isPlainObject(cur) || !Object.hasOwn(cur, k)) return undefined;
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
/** JSON with object keys sorted recursively, so key order never matters. */
export function stableStringify(v: unknown): string {
  if (Array.isArray(v)) return '[' + v.map(stableStringify).join(',') + ']';
  if (isPlainObject(v)) {
    const keys = Object.keys(v).sort();
    return '{' + keys.map((k) => JSON.stringify(k) + ':' + stableStringify(v[k])).join(',') + '}';
  }
  return JSON.stringify(v) ?? 'null';
}
