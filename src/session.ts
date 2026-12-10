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
// Nights, seq ordering, duplicates and gap give-up.
import { MONEY_IN, MONEY_OUT, type CompiledRuleset, type Ev, type RulesetJson } from './contracts.js';
import { compileRuleset } from './rules/index.js';
import type { Account, Deferred, Resp, Session, Slot } from './state.js';
import { stableStringify } from './util.js';
import { validate } from './validate.js';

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
/** Processes ONE event of a night, in seq order (the pipeline; tests inject a fake). */
export type Processor = (s: Session, slot: Slot) => Promise<Resp>;

export const errResp = (status: number, error: string): Resp => ({ status, body: { error } });
const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

function canonical(ev: Ev): string {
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
function newSession(ev: Ev): Session {
  const config = ev.config;
  const accounts = new Map<string, Account>();
  for (const a of config.accounts) accounts.set(a.account_id, { available: a.balance, frozen: false });
  return {
    id: ev.session_id, config, slots: new Map(), givenUp: new Set(), nextSeq: 1, draining: false,
    gapTimer: null, history: [], rulesetP: null, accounts, holds: new Map(), holdUsage: new Map(),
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
/** UNKNOWN_ACCOUNT: a money event's account, or an INTERNAL transfer's payee, not in config. */
function accountError(s: Session, ev: Ev): string | null {
  if (!MONEY_IN.has(ev.type) && !MONEY_OUT.has(ev.type)) return null;
  if (!s.accounts.has(ev.account_id)) return 'UNKNOWN_ACCOUNT';
  if (ev.type === 'TRANSFER' && ev.rail === 'INTERNAL' && !s.accounts.has(ev.counterparty.account_id)) {
    return 'UNKNOWN_ACCOUNT';
  }
  return null;
}

/** compileRuleset must never reject (contract), but never trust it: degrade to "no rules". */
function startCompile(rules: RulesetJson): Promise<CompiledRuleset> {
  const empty = (): Promise<CompiledRuleset> =>
    compileRuleset({ ...rules, rules: [] });
  try {
    return compileRuleset(rules).catch((e) => { log('compileRuleset rejected', e); return empty(); });
  } catch (e) {
    log('compileRuleset threw', e);
    return empty();
  }
}

function hasPendingAfter(s: Session): boolean {
  for (const [seq, sl] of s.slots) if (seq > s.nextSeq && sl.state === 'pending') return true;
  return false;
}

/**
 * Every night of the process, keyed by session_id, and the ordering logic over them.
 * The app owns one store; each test builds its own, so no state leaks between them.
 */
export class SessionStore {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly processor: Processor) {}

  /** Entry point for every POST /decide body that parsed as a JSON object. */
  async handleEvent(body: Record<string, any>): Promise<Resp> {
    const v = validate(body);
    if (!v.ok) return errResp(400, v.error);
    const ev = v.ev;

    let s = this.sessions.get(ev.session_id);
    if (!s) {
      if (ev.type !== 'SESSION_START') return errResp(400, 'UNKNOWN_SESSION');
      // Created synchronously, before any await, so a concurrent duplicate SESSION_START finds it.
      s = newSession(ev);
      this.sessions.set(s.id, s);
    } else {
      const accErr = accountError(s, ev);
      if (accErr) return errResp(400, accErr);
    }

    const canon = canonical(ev);
    const existing = s.slots.get(ev.seq);
    if (existing) {
      if (existing.canonical !== canon) return errResp(409, 'PAYLOAD_MISMATCH');
      return existing.done.promise;            // the FIRST answer, even if the rules changed since
    }
    if (s.givenUp.has(ev.seq) || ev.seq < s.nextSeq) return errResp(409, 'STALE_SEQ');

    const slot: Slot = { seq: ev.seq, ev, canonical: canon, state: 'pending', done: deferred<Resp>() };
    if (ev.type === 'SESSION_START') slot.compile = startCompile(ev.config.rules);
    if (ev.type === 'RULES_UPDATE') slot.compile = startCompile(ev.rules);
    s.slots.set(ev.seq, slot);
    void this.drain(s);
    return slot.done.promise;
  }

  /** Stops every gap timer and forgets every night (tests; a clean shutdown). */
  close(): void {
    for (const s of this.sessions.values()) if (s.gapTimer) clearTimeout(s.gapTimer);
    this.sessions.clear();
  }

  /** Process slots strictly in seq order, one at a time per session. */
  private async drain(s: Session): Promise<void> {
    if (s.draining) return;
    s.draining = true;
    let slot: Slot | undefined;
    while ((slot = s.slots.get(s.nextSeq)) && slot.state === 'pending') {
      if (s.gapTimer) { clearTimeout(s.gapTimer); s.gapTimer = null; }   // only when the hole is filled
      slot.state = 'processing';
      let resp: Resp;
      try {
        resp = await this.processor(s, slot);
      } catch (e) {
        log('processEvent failed', s.id, slot.seq, e);
        resp = errResp(500, 'INTERNAL');
      }
      slot.response = resp;
      slot.state = 'done';
      slot.done.resolve(resp);
      s.nextSeq++;
    }
    s.draining = false;
    if (!s.gapTimer && hasPendingAfter(s)) {
      s.gapTimer = setTimeout(() => this.onGap(s), s.config.gap_timeout_ms);
    }
  }

  /** Give up every missing seq below the lowest waiting one, in one go. */
  private onGap(s: Session): void {
    s.gapTimer = null;
    if (s.draining) return;                     // drain re-arms the timer when it finishes
    let low = Infinity;
    for (const [seq, sl] of s.slots) if (seq > s.nextSeq && sl.state === 'pending' && seq < low) low = seq;
    if (low === Infinity) return;
    for (let q = s.nextSeq; q < low; q++) s.givenUp.add(q);
    s.nextSeq = low;
    void this.drain(s);
  }
}
