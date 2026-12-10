// OWNER: member A. Sessions, ordering, duplicates, gap give-up (PS §6; plan §3).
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

/** Processes ONE event of a night, in seq order (the pipeline; tests inject a fake). */
export type Processor = (s: Session, slot: Slot) => Promise<Resp>;

export const errResp = (status: number, error: string): Resp => ({ status, body: { error } });
const log = (...a: unknown[]) => console.error(new Date().toISOString(), ...a);

function canonical(ev: Ev): string {
  const { received_at: _ignored, ...rest } = ev;
  return stableStringify(rest);
}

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

/** UNKNOWN_ACCOUNT (PS §8.4): a money event's account, or an INTERNAL transfer's payee, not in config. */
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

  /** Give up every missing seq below the lowest waiting one, in one go (decision D5). */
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
