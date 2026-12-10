// compileRuleset: English rule texts → compiled rules. Cached by text, all rules in parallel,
// a 5.5 s deadline, and it never rejects: a rule that cannot be compiled never matches.
import type { CompileRulesetFn } from '../contracts.js';
import { crosscheck } from './crosscheck.js';
import { buildRuleset } from './evaluator.js';
import { applyOutcome, neverMatching } from './fallback.js';
import { callLLM, log, targets, type Target } from './llm.js';
import { normalize, type Body } from './normalize.js';
import { SYSTEM_PROMPT, userPrompt } from './prompt.js';

const CALL_TIMEOUT_MS = 3_500;
const RULESET_DEADLINE_MS = 5_500;
const MAX_TARGETS = 10;           // (model, key) pairs tried per rule; the ruleset deadline still caps the time

/** text → compiled body. Successful compiles are kept; failures are dropped so a later night can retry. */
const cache = new Map<string, Promise<Body | null>>();

/** Pre-seed known-good compiles (e.g. the Night 0 texts) so they never need the LLM. */
export function seed(text: string, body: Body): void {
  cache.set(text, Promise.resolve(body));
}

/** Up to 2 attempts on one (model, key) (the 2nd with feedback). Throws only if the FIRST call fails outright. */
async function tryModel(t: Target, text: string): Promise<Body | null> {
  let feedback: { previous: string; problems: string[] } | undefined;
  let best: { body: Body; issues: number } | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    let answer: string;
    try {
      answer = await callLLM(t, SYSTEM_PROMPT, userPrompt(text, feedback), CALL_TIMEOUT_MS);
    } catch (e) {
      if (attempt === 0) throw e;                         // let the caller move on to the next model
      log(`compiler: retry failed (${(e as Error).message}); keeping the first answer`);
      break;
    }
    const n = normalize(answer);
    if (!n.ok) {
      feedback = { previous: answer, problems: n.problems };
      continue;
    }
    const body = applyOutcome(n.body, text);
    const issues = crosscheck(text, body);
    if (issues.length === 0) return body;
    if (!best || issues.length < best.issues) best = { body, issues: issues.length };
    feedback = { previous: answer, problems: issues };
  }
  if (best) log(`compiler: kept a rule with ${best.issues} cross-check issue(s): ${text.slice(0, 80)}…`);
  return best?.body ?? null;
}

async function compileText(text: string): Promise<Body | null> {
  if (targets().length === 0) {
    log('compiler: no LLM key set (LLM_API_KEYS / GROQ_API_KEY / OPENROUTER_API_KEY) → never-matching rule');
    return null;
  }
  for (const t of targets().slice(0, MAX_TARGETS)) {
    try {
      const body = await tryModel(t, text);
      if (body) {
        if (process.env.LLM_DEBUG) log(`compiler: compiled by ${t.name} ${t.model} key#${t.keyNo}: ${text.slice(0, 50)}…`);
        return body;
      }
    } catch (e) {
      log(`compiler: ${(e as Error).message}`);
    }
  }
  return null;
}

/** For tests: compile one text with the LLM, bypassing the cache. */
export const compileTextUncached = compileText;

/** Cached, shared between concurrent nights. Resolves to null if the text could not be compiled. */
export function compileRuleText(text: string): Promise<Body | null> {
  let p = cache.get(text);
  if (!p) {
    p = compileText(text).then((b) => {
      if (!b) cache.delete(text);
      return b;
    });
    cache.set(text, p);
  }
  return p;
}

export const compileRuleset: CompileRulesetFn = async (rs) => {
  try {
    const enabled = rs.rules.filter((r) => r.enabled);
    const deadline = new Promise<'timeout'>((r) => setTimeout(() => r('timeout'), RULESET_DEADLINE_MS).unref());
    const bodies = await Promise.all(
      enabled.map(async (r) => {
        const got = await Promise.race([compileRuleText(r.text).catch(() => null), deadline]);
        if (got === 'timeout') log(`compiler: deadline hit for rule ${r.id} → never-matching`);
        else if (got === null) log(`compiler: could not compile rule ${r.id} → never-matching`);
        const body = got && got !== 'timeout' ? got : neverMatching(r.text);
        return { id: r.id, priority: r.priority, ...body };
      }),
    );
    return buildRuleset(rs.default, bodies);
  } catch (e) {
    log('compiler: unexpected error → default-only ruleset', e);
    return buildRuleset(rs?.default ?? { decision: 'APPROVE', reason: 'NONE' }, []);
  }
};
