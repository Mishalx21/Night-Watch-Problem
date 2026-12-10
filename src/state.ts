// OWNER: member A. The per-night state, as types only (PS §5, §6, §10).
// No logic lives here, so the ledger, the pipeline and the ordering layer can all share
// these shapes without depending on one another.
import type { CompiledRuleset, Ev } from './contracts.js';

/** One HTTP answer: a status and its JSON body. Stored per seq and replayed to duplicates. */
export interface Resp { status: number; body: object }

export interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }

/** One seq of a night, from its first valid arrival until the end of the night. */
export interface Slot {
  seq: number;
  ev: Ev;
  canonical: string;                       // stableStringify(ev without received_at), decision D3
  state: 'pending' | 'processing' | 'done';
  done: Deferred<Resp>;                    // every HTTP waiter for this seq awaits this
  response?: Resp;                         // set when done
  compile?: Promise<CompiledRuleset>;      // SESSION_START / RULES_UPDATE: started at ARRIVAL
}

export interface Account { available: number; frozen: boolean }
export interface Hold { accountId: string; amount: number; open: boolean; ev: Ev }

/** Everything one night (one session_id) remembers. Nothing is shared between nights. */
export interface Session {
  id: string;
  config: Record<string, any>;
  slots: Map<number, Slot>;                // every seq that has arrived validly, kept forever
  givenUp: Set<number>;
  nextSeq: number;
  draining: boolean;
  gapTimer: NodeJS.Timeout | null;
  history: Ev[];                           // processed valid events, seq order
  rulesetP: Promise<CompiledRuleset> | null; // set when SESSION_START / RULES_UPDATE is PROCESSED (D7)
  accounts: Map<string, Account>;
  holds: Map<number, Hold>;
  holdUsage: Map<string, number>;          // "YYYY-MM-DDTHH" (Dhaka) -> HOLDs taken
  confirmedFraudPayees: Set<string>;
}
