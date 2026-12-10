// Member A — sessions, ordering, duplicates (plan §3, §2.1 checks 6–7).
import type { CompiledRuleset, Ev, RulesetJson } from './contracts.js';
import { MONEY_IN, MONEY_OUT } from './contracts.js';
import { compileRuleset } from './rules/index.js';
import { stableStringify } from './util.js';
import { validate } from './validate.js';

export type HttpResult = { status: number; body: object };

const log = (...args: unknown[]) => console.error(new Date().toISOString(), ...args);

// ---------- state ----------

export interface SessionConfig {
  night_start: string;
  night_end: string;
  hold_capacity_per_hour: number;
  gap_timeout_ms: number;
  accounts: { account_id: string; customer_id: string; balance: number }[];
  rules: RulesetJson;
}

interface Deferred<T> { promise: Promise<T>; resolve: (v: T) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

export interface Slot {
  seq: number;
  ev: Ev;
  canonical: string;                                  // canon(ev), D3
  state: 'pending' | 'processing' | 'done';
  done: Deferred<HttpResult>;                         // every HTTP waiter for this seq awaits this
  response?: HttpResult;                              // set when done
  /** SESSION_START / RULES_UPDATE only: compile started at ARRIVAL (§7.6). null = compile failed (defensive). */
  compile?: Promise<CompiledRuleset | null>;
  rules?: RulesetJson;                                // the ruleset JSON that `compile` came from
}

export interface Hold { accountId: string; amount: number; open: boolean; ev: Ev }

export interface Session {
  id: string;
  config: SessionConfig;
  slots: Map<number, Slot>;                           // every seq that arrived validly, kept forever
  givenUp: Set<number>;
  nextSeq: number;                                    // next seq to process; starts at 1
  draining: boolean;
  gapTimer: NodeJS.Timeout | null;
  history: Ev[];                                      // processed valid events, seq order
  /** The ruleset in force. Set when SESSION_START / RULES_UPDATE is PROCESSED in seq order (D7). */
  rulesetP: Promise<CompiledRuleset | null> | null;
  rulesJson: RulesetJson | null;                      // JSON of the ruleset in force (for its default)
  // ledger state (used by ledger.ts / pipeline.ts)
  accounts: Map<string, { balance: number; frozen: boolean }>;   // balance = AVAILABLE balance
  holds: Map<number, Hold>;                           // by seq of the held event
  holdUsage: Map<string, number>;                     // "YYYY-MM-DDTHH" -> holds taken that hour
  confirmedFraudPayees: Set<string>;
}

export type ProcessFn = (s: Session, slot: Slot) => HttpResult | Promise<HttpResult>;

// ---------- helpers ----------

const err = (status: number, error: string): HttpResult => ({ status, body: { error } });

/** D3: duplicate comparison ignores received_at. Flip INCLUDE_RECEIVED_AT to compare it too. */
const INCLUDE_RECEIVED_AT = false;
export function canon(ev: Record<string, unknown>): string {
  if (INCLUDE_RECEIVED_AT) return stableStringify(ev);
  const { received_at: _ignored, ...rest } = ev;
  return stableStringify(rest);
}

function startCompile(rules: RulesetJson): Promise<CompiledRuleset | null> {
  try {
    return compileRuleset(rules).catch((e) => {
      log('compileRuleset rejected (should never happen)', e);
      return null;
    });
  } catch (e) {
    log('compileRuleset threw (should never happen)', e);
    return Promise.resolve(null);
  }
}

export function newSession(ev: Ev): Session {
  const config = ev.config as SessionConfig;
  const accounts = new Map<string, { balance: number; frozen: boolean }>();
  for (const a of config.accounts) accounts.set(a.account_id, { balance: a.balance, frozen: false });
  return {
    id: ev.session_id,
    config,
    slots: new Map(),
    givenUp: new Set(),
    nextSeq: 1,
    draining: false,
    gapTimer: null,
    history: [],
    rulesetP: null,
    rulesJson: null,
    accounts,
    holds: new Map(),
    holdUsage: new Map(),
    confirmedFraudPayees: new Set(),
  };
}

/** §2.1 check 7: money event's account_id, or an INTERNAL transfer's payee, must be in config.accounts. */
function unknownAccount(s: Session, ev: Ev): boolean {
  if (!MONEY_IN.has(ev.type) && !MONEY_OUT.has(ev.type)) return false;
  if (!s.accounts.has(ev.account_id)) return true;
  return ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id);
}

// ---------- the store ----------

export function createSessionStore(processEvent: ProcessFn) {
  const sessions = new Map<string, Session>();

  /** Synchronous until the final await (plan §3.2). */
  async function handleEvent(body: Record<string, unknown>): Promise<HttpResult> {
    const v = validate(body);
    if (!v.ok) return err(400, v.error);
    const ev = v.ev;

    let s = sessions.get(ev.session_id);
    if (!s) {
      if (ev.type !== 'SESSION_START') return err(400, 'UNKNOWN_SESSION');
      s = newSession(ev);                       // created synchronously: a concurrent duplicate finds it
      sessions.set(ev.session_id, s);
    }
    if (unknownAccount(s, ev)) return err(400, 'UNKNOWN_ACCOUNT');

    const c = canon(ev);
    const existing = s.slots.get(ev.seq);
    if (existing) {                             // duplicate: pending, processing or done
      if (existing.canonical !== c) return err(409, 'PAYLOAD_MISMATCH');
      return existing.done.promise;             // the FIRST answer, even if rules changed since
    }
    if (s.givenUp.has(ev.seq)) return err(409, 'STALE_SEQ');

    const slot: Slot = { seq: ev.seq, ev, canonical: c, state: 'pending', done: deferred<HttpResult>() };
    if (ev.type === 'SESSION_START' || ev.type === 'RULES_UPDATE') {
      slot.rules = (ev.type === 'SESSION_START' ? ev.config.rules : ev.rules) as RulesetJson;
      slot.compile = startCompile(slot.rules);  // start now; takes effect when processed (D7)
    }
    s.slots.set(ev.seq, slot);
    void drain(s);
    return slot.done.promise;
  }

  /** One loop per session, strictly in seq order (plan §3.4). */
  async function drain(s: Session): Promise<void> {
    if (s.draining) return;
    s.draining = true;
    try {
      for (;;) {
        const slot = s.slots.get(s.nextSeq);
        if (!slot || slot.state !== 'pending') break;
        if (s.gapTimer) { clearTimeout(s.gapTimer); s.gapTimer = null; }   // only when the hole is filled
        slot.state = 'processing';
        let resp: HttpResult;
        try {
          resp = await processEvent(s, slot);
        } catch (e) {
          log(`processEvent threw (session ${s.id}, seq ${slot.seq})`, e);
          resp = err(500, 'INTERNAL');            // never wedge the session
        }
        slot.state = 'done';
        slot.response = resp;
        slot.done.resolve(resp);
        s.nextSeq++;
      }
    } finally {
      s.draining = false;
    }
    scheduleGap(s);
  }

  function lowestPending(s: Session): number | undefined {
    let low: number | undefined;
    for (const slot of s.slots.values()) {
      if (slot.state === 'pending' && (low === undefined || slot.seq < low)) low = slot.seq;
    }
    return low;
  }

  /** Start the gap timer once per hole; later arrivals never restart it. */
  function scheduleGap(s: Session): void {
    if (s.gapTimer || s.draining) return;
    const low = lowestPending(s);
    if (low === undefined || low <= s.nextSeq) return;
    s.gapTimer = setTimeout(() => onGap(s), s.config.gap_timeout_ms);
  }

  /** D5: give up the whole run of missing seqs below the first pending one. */
  function onGap(s: Session): void {
    s.gapTimer = null;
    if (s.draining) return;                       // drain will reschedule when it stops
    const low = lowestPending(s);
    if (low === undefined || low <= s.nextSeq) { void drain(s); return; }
    for (let q = s.nextSeq; q < low; q++) s.givenUp.add(q);
    log(`session ${s.id}: gave up seq ${s.nextSeq}..${low - 1}`);
    s.nextSeq = low;
    void drain(s);
  }

  return { handleEvent, sessions };
}
