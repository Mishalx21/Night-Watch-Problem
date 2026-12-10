// Member B — cheap checks of the compiled rule against the text (plan §7.4).
// The outcome (decision/reason/freeze/stop) is fixed separately by applyOutcome, so only the condition is checked here.
import type { Cond } from './conditions.js';
import type { Body } from './normalize.js';

function walk(c: Cond, leaf: (l: { fact: string; op: string; value?: unknown }) => void): void {
  if ('all' in c) c.all.forEach((x) => walk(x, leaf));
  else if ('any' in c) c.any.forEach((x) => walk(x, leaf));
  else if ('not' in c) walk(c.not, leaf);
  else leaf(c);
}

const QUOTE_RE = /["“”]([^"“”]*)["“”]/g;

/** Problems found (empty = looks right). */
export function crosscheck(text: string, body: Body): string[] {
  const problems: string[] = [];
  const ruleNumbers = new Set<number>();
  const ruleStrings: string[] = [];
  walk(body.when, (l) => {
    const w = /_(\d+)m(?:_inc)?$/.exec(l.fact);
    if (w) ruleNumbers.add(Number(w[1]));
    const vals = Array.isArray(l.value) ? l.value : [l.value];
    for (const v of vals) {
      if (typeof v === 'number') ruleNumbers.add(Math.abs(v));
      if (typeof v === 'string') {
        ruleStrings.push(v);
        for (const d of v.match(/\d+/g) ?? []) ruleNumbers.add(Number(d));   // e.g. "60+", "7000"
      }
    }
  });

  // Every double-quoted string in the text must appear exactly as a string value.
  const quoted = [...text.matchAll(QUOTE_RE)].map((m) => m[1]!);
  for (const q of quoted) {
    if (!ruleStrings.includes(q)) problems.push(`the quoted text "${q}" must appear exactly as a string value`);
  }

  // Every number in the text (outside quotes) must appear in the rule, as a value or as a feature window.
  const unquoted = text.replace(QUOTE_RE, ' ').replace(/\b\d{2}-\d{2}\b/g, (m) => m.replace('-', ' '));
  for (const n of (unquoted.match(/\d+/g) ?? []).map(Number)) {
    if (!ruleNumbers.has(n)) problems.push(`the number ${n} from the text is missing from the rule`);
  }
  return problems;
}
