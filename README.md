# Night Watch

**A real-time fraud rule engine for Byte City Bank** — BYTE CITY AI Hackathon, RUET CSE Fest 2K27, Mission 01.

**Live service:** <https://night-watch-problem-production.up.railway.app> &nbsp;·&nbsp; `GET /health` → `{"status":"ok"}`

A grader streams the events of many simulated banking nights to this service, several nights at once.
For every event, Night Watch:

1. **puts it in its place** in its night, even when events arrive late, twice, out of order or never;
2. **keeps the bank's state**: balances, holds, freezes, analyst verdicts and the history of the night;
3. **reads the live fraud rules**, which arrive as spoken English and can be replaced mid-night, turns each into an
   exact rule with an LLM, and evaluates it;
4. **returns the one correct answer** synchronously: `APPROVE`, `HOLD`, `DECLINE` or `ACK`.

The full problem is in [Night_Watch_Problem_Statement.pdf](Night_Watch_Problem_Statement.pdf) and
[Night_Watch_Rule_Language.pdf](Night_Watch_Rule_Language.pdf).

---

## Contents

- [Quick start](#quick-start)
- [API](#api)
- [Configuration](#configuration)
- [Architecture](#architecture)
- [How a money event is decided](#how-a-money-event-is-decided)
- [Rules engine: English to rules](#rules-engine-english-to-rules)
- [Correctness under messy delivery and load](#correctness-under-messy-delivery-and-load)
- [Decisions where the specification leaves room](#decisions-where-the-specification-leaves-room)
- [Testing](#testing)
- [Deploying](#deploying)
- [Project layout](#project-layout)

---

## Quick start

Requires **Node.js 20 or later**.

```bash
npm ci
cp .env.example .env         # then put your LLM keys in .env (see Configuration)
npm run dev                  # development server on http://localhost:3000, reloads on change
```

```bash
curl http://localhost:3000/health                      # {"status":"ok"}
BASE_URL=http://localhost:3000 npm run replay          # replays the practice night: 7/7 passed
```

Production build:

```bash
npm run build && npm start   # compiles src/ to dist/ and runs dist/main.js
```

---

## API

| Method | Path | Response |
|---|---|---|
| `GET` | `/health` | `200 {"status":"ok"}` |
| `POST` | `/decide` | One event in, one decision out. Every event type uses this route; its `type` says which one it is |

**Example** — the practice night's transfer, after a SIM swap and two failed logins (Night 0, seq 6):

```json
{ "session_id": "S-014", "seq": 6, "type": "TRANSFER",
  "ts": "2026-12-10T23:20:00+06:00", "received_at": "2026-12-10T23:20:03+06:00",
  "customer": { "id": "C-113", "segment": "SALARIED", "age_band": "26-35", "avg_monthly_out": 30000,
                "home_geo": "Rajshahi", "account_age_days": 1460, "last_active_days": 1 },
  "account_id": "A-113", "amount": 15000, "rail": "NPSB", "device_id": "D-ff02", "geo": "Dhaka",
  "counterparty": { "account_id": "X-771", "bank": "Eastern Bank", "name": "Rakib Traders", "first_seen": null },
  "memo": "invest bonus" }
```

```json
{ "decision": "HOLD",
  "reason_codes": ["ACCOUNT_TAKEOVER"],
  "matched_rules": ["R-ATO-03"],
  "actions": [],
  "balance_after": 65000,
  "facts": { "f.mins_since_sim_swap": 15, "counterparty.is_new": true,
             "f.out_count_10m": 0, "f.failed_logins_45m": 2 },
  "explanation": "HOLD by R-ATO-03 (ACCOUNT_TAKEOVER); facts: f.mins_since_sim_swap=15, counterparty.is_new=true, f.out_count_10m=0, f.failed_logins_45m=2." }
```

Every non-money event answers `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}`.

| Status | When |
|---|---|
| `200` | A valid event (the body above, or the `ACK`) |
| `400` | `MALFORMED_JSON`, `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE`, `UNKNOWN_SESSION`, `UNKNOWN_ACCOUNT` |
| `409` | `PAYLOAD_MISMATCH` (same `seq`, different payload), `STALE_SEQ` (the night already moved past that `seq`) |

Every error body is JSON: `{"error": "<CODE>"}`. The service never answers `422`: see the decisions below.

---

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `LLM_API_KEYS` | none | Gemini API keys, comma-separated, tried in order (`LLM_API_KEY` or `GEMINI_API_KEY` also accepted for one key) |
| `GROQ_API_KEY` | none | Optional fallback when every Gemini key is rate-limited |
| `OPENROUTER_API_KEY` | none | Optional last fallback (free models) |
| `LLM_MODELS`, `GROQ_MODELS`, `OPENROUTER_MODELS` | built in | Optional: override the model lists (comma-separated) |
| `LLM_DEBUG` | off | `1` logs which provider, model and key compiled each rule |

For local runs put them in `.env` (git-ignored); [src/main.ts](src/main.ts) loads it at start. On a host, set them as
environment variables. Without any key the service still runs: every rule it has not seen before compiles to a rule
that never matches, so events get the ruleset's default decision.

---

## Architecture

A layered pipeline. Each layer only calls the one below it.

```
main.ts ──► server.ts ──► session.ts ──► pipeline.ts ──► ledger.ts
 start       HTTP          ordering        decision         money
                           │                 │
                           ▼                 ▼
                       validate.ts        rules/   (compile English + evaluate)
```

| File | Responsibility |
|---|---|
| [src/main.ts](src/main.ts) | Process entry point: loads `.env`, starts the server, logs instead of crashing |
| [src/server.ts](src/server.ts) | Express app: raw body parsing, routes, JSON-only errors |
| [src/validate.ts](src/validate.ts) | Field-by-field validation, including real calendar dates → `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE` |
| [src/session.ts](src/session.ts) | `SessionStore`: one state per night, strict `seq` order, duplicates, gap give-up |
| [src/pipeline.ts](src/pipeline.ts) | The decision steps for one event (below) |
| [src/ledger.ts](src/ledger.ts) | Available balances, holds, hold capacity, freezes, analyst verdicts |
| [src/rules/](src/rules/) | Rules engine: compiles the English rules and evaluates them |
| [src/state.ts](src/state.ts) | Per-night state types |
| [src/contracts.ts](src/contracts.ts) | Types shared between the service and the rules engine |
| [src/explain.ts](src/explain.ts) | The human-readable `explanation` of money events |
| [src/time.ts](src/time.ts), [src/util.ts](src/util.ts) | Timestamp and JSON helpers |

All state lives in memory, in one process.

---

## How a money event is decided

Every valid, new money event goes through these steps in order (Problem Statement §10.2):

| Step | What happens |
|---|---|
| 1. Money in | `SALARY_CREDIT` / `REMITTANCE_IN`: credited (even into a frozen account) → `APPROVE`. No rules |
| 2. Frozen | The account was frozen earlier tonight → `DECLINE ["ACCOUNT_FROZEN"]` |
| 3. Funds | Available balance lower than the amount → `DECLINE ["INSUFFICIENT_FUNDS"]` |
| 4. Rules | The live ruleset is evaluated → decision, reasons, matched rules, facts |
| 5. Hold capacity | A `HOLD` when this hour's analyst capacity (Dhaka clock) is used up → `APPROVE ["HOLD_CAPACITY_EXCEEDED"]` |
| 6. Freeze | A final `DECLINE` from a rule that says "freeze the account" → a `FREEZE` action; the account stays frozen all night |
| 7. Apply | `APPROVE` debits, `HOLD` reserves, `DECLINE` changes nothing; an approved `INTERNAL` transfer credits the receiver at once |

`ANALYST_VERDICT` on an open hold: `FRAUD` releases the money, `LEGIT` captures it (and credits an `INTERNAL`
receiver). A `FRAUD` verdict on any transfer marks its payee as confirmed fraud for the rest of the night.

---

## Rules engine: English to rules

Each rule arrives as spoken English, for example:

> *If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was
> swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.*

and is compiled to an exact rule:

```json
{ "when": { "all": [ { "fact": "f.failed_logins_45m",   "op": "gte", "value": 2 },
                     { "fact": "f.mins_since_sim_swap", "op": "lte", "value": 60 } ] },
  "then": { "decision": "HOLD", "reason": "ACCOUNT_TAKEOVER", "freeze": false },
  "stop": false }
```

**Compiling** ([compiler.ts](src/rules/compiler.ts)):

1. [prompt.ts](src/rules/prompt.ts) gives the model the whole keyword table — generated from the same
   [keywords.ts](src/rules/keywords.ts) table the engine computes from, so the model is never told about a feature
   that does not exist — plus the desk's wording conventions and worked examples.
2. [llm.ts](src/rules/llm.ts) asks **Gemini** at temperature 0 for JSON. Free-tier keys are rate-limited per model
   and key, so it rotates over every (model, key) pair, then **Groq**, then **OpenRouter**, skipping any pair that is
   cooling down after a `429`.
3. [normalize.ts](src/rules/normalize.ts) checks the JSON and repairs look-alike feature names: the time window decides
   the keyword (e.g. outgoing payments over 60 minutes is `f.out_cnt_60m`, not `f.out_count_60m`).
4. [fallback.ts](src/rules/fallback.ts) re-reads the outcome (decision, reason, freeze, stop) straight from its fixed
   wording, and [crosscheck.ts](src/rules/crosscheck.ts) requires every number and quoted string of the text to
   appear in the rule — otherwise the model is asked once more, with the problem named.
5. Results are cached by text, all rules of a ruleset compile in parallel, and a 5.5 s deadline applies. A rule that
   still cannot be compiled never matches, so one bad rule never breaks a ruleset.

**Evaluating** ([evaluator.ts](src/rules/evaluator.ts)): rules run in `(priority, id)` order (ids by code point);
[conditions.ts](src/rules/conditions.ts) implements the strict operators (a missing fact or a type mismatch is `false`
for every operator except `is_missing`; booleans are never numbers); [facts.ts](src/rules/facts.ts) computes the
built-in facts and [features.ts](src/rules/features.ts) one generic engine for all 49 `f.*` features over the night's
history. `facts` in the response lists every table keyword that an enabled rule reads, `null` when missing.

---

## Correctness under messy delivery and load

- **One night, one event at a time.** Each night has its own queue, processed strictly in `seq` order whatever the
  arrival order, so a burst of concurrent withdrawals on one account is applied one by one and never overdraws it.
- **Money is synchronous.** Nothing can run between reading a balance and writing it.
- **Lost events.** A missing `seq` is waited for `gap_timeout_ms` (1.5 s), then given up; a late copy gets `STALE_SEQ`.
- **Duplicates.** A repeated `seq` gets exactly its first answer, even if the rules changed since; a different payload
  gets `PAYLOAD_MISMATCH`.
- **Invalid events** (`400`) change nothing and do not take their `seq`'s turn.
- **Nights are isolated.** Every piece of state lives inside its night's session object.

---

## Decisions where the specification leaves room

| Situation | What the service does | Why |
|---|---|---|
| A duplicate arrives with a different `received_at` | Treated as the same event; key order is ignored too | A re-delivery can be received at a different time; the event itself is unchanged |
| `type` is not a string (e.g. `5`) | `400 INVALID_FIELD` | A field of the wrong type; `UNKNOWN_TYPE` is kept for unknown names |
| `received_at` earlier than `ts` | `400 INVALID_FIELD` | The specification guarantees it never happens, so it is an impossible value |
| Several `seq` in a row are missing | All given up together, one `gap_timeout_ms` after the gap was first seen | Waiting once per missing event could exceed the 8-second request limit |
| Later events arrive while waiting for a gap | The gap timer is not restarted | The wait is measured from when the gap was first seen |
| A ruleset arrives (`SESSION_START`, `RULES_UPDATE`) | Compiling starts on arrival; the ACK does not wait; the ruleset applies from its own `seq` | Saves time against the 8-second limit, and an early `RULES_UPDATE` never affects the events before it |
| A ruleset cannot be compiled | The normal ACK; rules that cannot be compiled never match | The expected answer is always the ACK, so `422` would only lose marks |
| Several matching rules do not stop evaluation | The strictest decision wins (`DECLINE` > `HOLD` > `APPROVE`); `matched_rules` lists all of them | A later rule must be able to escalate an earlier `HOLD`; a `stop` rule prevents it |
| Their `reason_codes` | Only the reasons of matched rules with the winning decision, in order, without repeats | Organizer clarification |
| The default decision is `HOLD` | It uses hold capacity like a rule's `HOLD` | Hold capacity applies to any final `HOLD` |
| A bug throws while processing an event | That `seq` answers `500`; the night continues | One bad event must not block the rest of the night |

---

## Testing

```bash
npm run typecheck   # type-checks src/ and test/
npm test            # unit and integration tests (vitest), no server needed
```

`test/b/compiler.live.test.ts` calls the LLM for real and is skipped when no key is set.

Replay the practice night against any running service — locally or the deployed one:

```bash
BASE_URL=http://localhost:3000 npm run replay                    # bash
$env:BASE_URL="http://localhost:3000"; npm run replay            # PowerShell
```

The replay sends every delivery of [test/fixtures/night0.json](test/fixtures/night0.json), including the out-of-order
wave, and compares every graded field with the expected answer.

---

## Deploying

The service is deployed on **Railway**; [railway.json](railway.json) holds the settings.

- Build: `npm ci --include=dev && npm run build` (TypeScript is a dev dependency).
- Start: `npm start` (runs `dist/main.js`).
- Run **exactly one instance**, **always on**. Every night lives in memory: a second instance would split the nights
  between processes, and a restart or sleep wipes every night in progress.
- Set the LLM keys (see [Configuration](#configuration)) as environment variables on the host — never in the repository.

---

## Project layout

```
src/                 the service (the only code that is built and deployed)
src/rules/           the rules engine
test/a/              tests for the service
test/b/              tests for the rules engine (compiler.live.test.ts calls the LLM)
test/fixtures/       Night 0, the practice night with expected answers
test/replayNight0.ts replays a night against a running service
railway.json         Railway build and deploy settings
tsconfig.json        build: src/ → dist/
tsconfig.test.json   type-check: src/ and test/
```
