// Organizer clarifications: strictest decision wins (DECLINE > HOLD > APPROVE);
// reason_codes only from matched rules whose decision is the winning decision.
import { describe, expect, it } from 'vitest';
import type { Decision, Ev } from '../../src/contracts.js';
import { buildRuleset, evaluate, type CompiledRule } from '../../src/rules/evaluator.js';

const always = { all: [] } as any;                       // an empty all is true
const never = { any: [] } as any;                        // an empty any is false
const rule = (id: string, decision: Decision, reason: string, extra: Partial<CompiledRule> = {}): CompiledRule =>
  ({ id, priority: 10, when: always, then: { decision, reason, freeze: false }, stop: false, ...extra });

const ev = { session_id: 'S', seq: 2, type: 'TRANSFER', ts: '2026-12-10T23:00:00+06:00' } as Ev;
const ctx = { history: [], availableBalance: 1000, confirmedFraudPayees: new Set<string>() };
const run = (rules: CompiledRule[]) =>
  evaluate(buildRuleset({ decision: 'APPROVE', reason: 'NONE' }, rules), ev, ctx);

describe('combining matched rules', () => {
  it('strictest decision wins; reasons only from rules with that decision', () => {
    const r = run([
      rule('R-1', 'HOLD', 'ACCOUNT_TAKEOVER'),
      rule('R-2', 'DECLINE', 'MULE_ACTIVITY'),
      rule('R-3', 'APPROVE', 'NONE'),
      rule('R-4', 'DECLINE', 'CARD_TESTING'),
    ]);
    expect(r.decision).toBe('DECLINE');
    expect(r.reasonCodes).toEqual(['MULE_ACTIVITY', 'CARD_TESTING']);
    expect(r.matchedRules).toEqual(['R-1', 'R-2', 'R-3', 'R-4']);   // matched_rules still lists every match
  });

  it('a HOLD win ignores reasons of matched APPROVE rules', () => {
    const r = run([rule('R-1', 'APPROVE', 'SOCIAL_ENGINEERING_SCAM'), rule('R-2', 'HOLD', 'DORMANT_REACTIVATION')]);
    expect(r.decision).toBe('HOLD');
    expect(r.reasonCodes).toEqual(['DORMANT_REACTIVATION']);
  });

  it('winning reasons are de-duplicated in evaluation order', () => {
    const r = run([rule('R-1', 'HOLD', 'MULE_ACTIVITY'), rule('R-2', 'HOLD', 'ACCOUNT_TAKEOVER'), rule('R-3', 'HOLD', 'MULE_ACTIVITY')]);
    expect(r.reasonCodes).toEqual(['MULE_ACTIVITY', 'ACCOUNT_TAKEOVER']);
  });

  it('a single APPROVE match with no fraud reason → ["NONE"]', () => {
    const r = run([rule('R-1', 'APPROVE', 'NONE')]);
    expect(r).toMatchObject({ decision: 'APPROVE', reasonCodes: ['NONE'], matchedRules: ['R-1'] });
  });

  it('freeze comes from a matched DECLINE rule; a stop rule ends evaluation', () => {
    const r = run([
      rule('R-1', 'DECLINE', 'ACCOUNT_TAKEOVER', { then: { decision: 'DECLINE', reason: 'ACCOUNT_TAKEOVER', freeze: true }, stop: true }),
      rule('R-2', 'HOLD', 'MULE_ACTIVITY', { priority: 20 }),
    ]);
    expect(r).toMatchObject({ decision: 'DECLINE', reasonCodes: ['ACCOUNT_TAKEOVER'], matchedRules: ['R-1'], freeze: true });
  });

  it('no match → the default', () => {
    const r = run([rule('R-1', 'DECLINE', 'MULE_ACTIVITY', { when: never })]);
    expect(r).toMatchObject({ decision: 'APPROVE', reasonCodes: ['NONE'], matchedRules: [] });
  });
});
