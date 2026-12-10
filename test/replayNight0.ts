// OWNER: member A. Replays a Night file against a running service and diffs every graded field.
// Usage:  BASE_URL=http://localhost:3000 npm run replay [-- path/to/night.json]
// Sends "seq" deliveries one at a time; each "ooo" block concurrently, in the wave's listed order,
// 0–100 ms apart. A fresh session_id is used per run so reruns against the same server don't collide.
import { readFileSync } from 'node:fs';
import { isPlainObject, stableStringify } from '../src/util.js';

const BASE = (process.env.BASE_URL ?? 'http://localhost:3000').replace(/\/$/, '');
const file = process.argv[2] ?? new URL('./fixtures/night0.json', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
const night = JSON.parse(readFileSync(file, 'utf8'));
const suffix = `-run${Date.now().toString(36)}`;

type Delivery = { event: any; wave: string; block?: number; status: number; body: any };
const deliveries: Delivery[] = night.deliveries;
const oooWaves = (night.waves ?? []).filter((w: any) => w.kind === 'ooo');

async function send(d: Delivery) {
  const ev = { ...d.event, session_id: d.event.session_id + suffix };
  const t0 = Date.now();
  const r = await fetch(`${BASE}/decide`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(ev) });
  const text = await r.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: r.status, body, ms: Date.now() - t0 };
}

const GRADED = ['decision', 'reason_codes', 'matched_rules', 'actions', 'balance_after', 'error'];
const show = (v: unknown) => (v === undefined ? 'absent' : JSON.stringify(v));
/** Top-level fields: absent and null are the same (PS §8.2: balance_after may be omitted or null).
 *  Key order never matters, as in the grader's field-by-field comparison. */
const sameField = (a: unknown, b: unknown) => stableStringify(a ?? null) === stableStringify(b ?? null);

/** problems = graded checks that fail; warnings = spec breaches that are not graded. */
function diff(d: Delivery, got: { status: number; body: any }): { problems: string[]; warnings: string[] } {
  const problems: string[] = [];
  const warnings: string[] = [];
  if (got.status !== d.status) problems.push(`status ${got.status} ≠ ${d.status}`);
  for (const k of GRADED) {
    if (!sameField(got.body?.[k], d.body?.[k])) problems.push(`${k} ${show(got.body?.[k])} ≠ ${show(d.body?.[k])}`);
  }
  // facts (PS §8.2): every expected fact must be PRESENT; a missing value is sent as null, never left out.
  const want: Record<string, unknown> = isPlainObject(d.body?.facts) ? d.body.facts : {};
  const have: Record<string, unknown> = isPlainObject(got.body?.facts) ? got.body.facts : {};
  for (const [k, v] of Object.entries(want)) {
    if (!Object.hasOwn(have, k)) problems.push(`facts.${k} absent ≠ ${show(v)} (a missing value must be sent as null)`);
    else if (stableStringify(have[k]) !== stableStringify(v)) problems.push(`facts.${k} ${show(have[k])} ≠ ${show(v)}`);
  }
  if (isPlainObject(d.body?.facts)) {
    for (const k of Object.keys(have)) {
      if (!Object.hasOwn(want, k)) warnings.push(`extra fact ${k}=${show(have[k])} (do not echo event.* or features no enabled rule reads)`);
    }
  }
  if (typeof d.body?.explanation === 'string' && typeof got.body?.explanation !== 'string') {
    warnings.push('explanation missing (required on money events, not scored)');
  }
  return { problems, warnings };
}

async function main() {
  console.log(`Replaying ${night.night ?? file} (${deliveries.length} deliveries) against ${BASE}`);
  const results = new Map<Delivery, { status: number; body: any; ms: number }>();
  for (let i = 0; i < deliveries.length;) {
    const d = deliveries[i];
    if (d.wave !== 'ooo') { results.set(d, await send(d)); i++; continue; }
    // Collect the whole ooo block, then fire it in the wave's order.
    const block: Delivery[] = [];
    while (i < deliveries.length && deliveries[i].wave === 'ooo' && deliveries[i].block === d.block) block.push(deliveries[i++]);
    const order: number[] = oooWaves[d.block ?? 0]?.order ?? block.map((b) => b.event.seq);
    const sorted = order.map((seq) => block.find((b) => b.event.seq === seq)!).filter(Boolean);
    await Promise.all(sorted.map(async (b, k) => {
      await new Promise((r) => setTimeout(r, k * Math.floor(Math.random() * 100)));
      results.set(b, await send(b));
    }));
  }
  let pass = 0;
  for (const d of deliveries) {
    const got = results.get(d)!;
    const { problems, warnings } = diff(d, got);
    if (!problems.length) pass++;
    const lines = [...problems, ...warnings.map((w) => `warn: ${w}`)];
    console.log(`${problems.length ? 'FAIL' : 'PASS'}  seq ${String(d.event.seq).padStart(3)}  ${d.event.type.padEnd(16)} ${String(got.ms).padStart(5)} ms${lines.length ? '\n      ' + lines.join('\n      ') : ''}`);
  }
  console.log(`\n${pass}/${deliveries.length} passed`);
  process.exitCode = pass === deliveries.length ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 2; });
