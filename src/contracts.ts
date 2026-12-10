// SHARED CONTRACT between member A (the bank) and member B (the brain).
// FROZEN after S0 setup: change only with both members agreeing (SOLUTION_PLAN §11.3).

export type EventType =
  | 'ANALYST_VERDICT' | 'BENEFICIARY_ADD' | 'BILL_PAY' | 'CARD_TXN' | 'DEVICE_CHANGE'
  | 'LOGIN' | 'MFS_CASHOUT' | 'PASSWORD_RESET' | 'REMITTANCE_IN' | 'RULES_UPDATE'
  | 'SALARY_CREDIT' | 'SESSION_END' | 'SESSION_START' | 'SIM_SWAP' | 'TRANSFER';

export const EVENT_TYPES: ReadonlySet<string> = new Set<EventType>([
  'ANALYST_VERDICT', 'BENEFICIARY_ADD', 'BILL_PAY', 'CARD_TXN', 'DEVICE_CHANGE',
  'LOGIN', 'MFS_CASHOUT', 'PASSWORD_RESET', 'REMITTANCE_IN', 'RULES_UPDATE',
  'SALARY_CREDIT', 'SESSION_END', 'SESSION_START', 'SIM_SWAP', 'TRANSFER',
]);
export const MONEY_IN: ReadonlySet<string> = new Set<EventType>(['SALARY_CREDIT', 'REMITTANCE_IN']);
export const MONEY_OUT: ReadonlySet<string> = new Set<EventType>(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);

export type Decision = 'APPROVE' | 'HOLD' | 'DECLINE';
/** A validated event: the raw JSON object exactly as received. */
export type Ev = Record<string, any> & { session_id: string; seq: number; type: EventType; ts: string };
export type FactValue = string | number | boolean | null;

export interface RulesetJson {
  version: string;
  default: { decision: Decision; reason: string };
  rules: { id: string; priority: number; enabled: boolean; text: string }[];
}

/** B owns the inside; opaque to A. */
export interface CompiledRuleset { readonly __brand: 'CompiledRuleset' }

// ---------- B provides, A calls (implementations exported from src/rules/index.ts) ----------
/** Never rejects. Always keeps rs.default. Rules that cannot be compiled become never-matching. */
export type CompileRulesetFn = (rs: RulesetJson) => Promise<CompiledRuleset>;
/** Pure and synchronous. Never throws. */
export type EvaluateFn = (rs: CompiledRuleset, ev: Ev, ctx: EvalContext) => RuleResult;

export interface RuleResult {
  decision: Decision;
  reasonCodes: string[];
  matchedRules: string[];
  freeze: boolean;                  // some matched DECLINE rule had freeze = true
  facts: Record<string, FactValue>; // every built-in fact / feature read by an enabled rule; null = missing
}

// ---------- A provides, B reads ----------
export interface EvalContext {
  history: readonly Ev[];           // processed valid events, seq order, EXCLUDING the current one
  availableBalance: number;         // of ev.account_id just before this event
  confirmedFraudPayees: ReadonlySet<string>;
}
