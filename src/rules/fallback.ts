// Member B — outcome parser + last-resort rule (plan §7.6).
// The outcome is always said with fixed words (RL §1.7), so it can be read without the LLM.
import type { Decision } from '../contracts.js';
import type { Body } from './normalize.js';

export interface Outcome { decision?: Decision; reason?: string; freeze?: boolean; stop?: boolean }

const REASON_PHRASES: [RegExp, string][] = [
  [/\baccount takeover\b/i, 'ACCOUNT_TAKEOVER'],
  [/\bmule activity\b/i, 'MULE_ACTIVITY'],
  [/\bsocial engineering scam\b/i, 'SOCIAL_ENGINEERING_SCAM'],
  [/\bcard testing\b/i, 'CARD_TESTING'],
  [/\bdormant reactivation\b/i, 'DORMANT_REACTIVATION'],
  [/\bno fraud reason\b/i, 'NONE'],
];

/** Each field is set only when the text says it unambiguously. */
export function parseOutcome(text: string): Outcome {
  const out: Outcome = {};
  const decisions = new Set(
    [...text.matchAll(/\b(approve|hold|decline)\s+it\b/gi)].map((m) => m[1]!.toUpperCase() as Decision),
  );
  if (decisions.size === 1) out.decision = [...decisions][0];
  const reasons = REASON_PHRASES.filter(([re]) => re.test(text)).map(([, r]) => r);
  if (reasons.length === 1) out.reason = reasons[0];
  out.freeze = /\bfreeze the account\b/i.test(text);
  const stop = /\b(?:don['’]?t|do not) check any further rules\b/i.test(text);
  const keep = /\bkeep checking the rest\b/i.test(text);
  if (stop !== keep) out.stop = stop;
  return out;
}

/** Overwrite the outcome with what the text says, where the text is unambiguous. */
export function applyOutcome(body: Body, text: string): Body {
  const o = parseOutcome(text);
  const decision = o.decision ?? body.then.decision;
  return {
    when: body.when,
    then: {
      decision,
      reason: o.reason ?? body.then.reason,
      freeze: decision === 'DECLINE' && (o.freeze || body.then.freeze === true),
    },
    stop: o.stop ?? body.stop,
  };
}

/** Last resort: a rule that never matches, with the outcome read from the text. */
export function neverMatching(text: string): Body {
  const o = parseOutcome(text);
  const decision = o.decision ?? 'APPROVE';
  return {
    when: { any: [] },
    then: { decision, reason: o.reason ?? 'NONE', freeze: decision === 'DECLINE' && o.freeze === true },
    stop: o.stop ?? false,
  };
}
