# Night Watch

A real-time fraud rule engine for Byte City Bank (BYTE CITY AI Hackathon, RUET CSE Fest 2K27).

The grader streams the events of many simulated banking nights to this service. For every event it
puts the night back in order, keeps each account's balance, holds and freezes, evaluates the live
fraud rules (sent as spoken English and replaced mid-night) and returns the one correct decision.

The full problem is in [Night_Watch_Problem_Statement.pdf](Night_Watch_Problem_Statement.pdf) and
[Night_Watch_Rule_Language.pdf](Night_Watch_Rule_Language.pdf).

## Status

| Part | State |
|---|---|
| HTTP API, validation, sessions, ordering, duplicates, gap give-up | Done, tested |
| Ledger: balances, holds, hold capacity, freezes, analyst verdicts | Done, tested |
| Rules engine: English → rules (LLM), evaluation, facts and features | Done, tested (Night 0 passes 7/7 locally and on the deployed service) |

## API

| Method | Path | Response |
|---|---|---|
| `GET` | `/health` | `200 {"status":"ok"}` |
| `POST` | `/decide` | One event in, one decision out (`200`), or an error: `400` / `409` `{"error": CODE}` |

## Run

Requires Node.js 20 or later.

```bash
npm ci
npm run dev                  # development, reloads on change (port 3000)
npm run build && npm start   # production: compiles src/ to dist/ and runs dist/main.js
```

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `3000` | HTTP port |
| `LLM_API_KEYS` | none | Gemini API keys, comma-separated, tried in order (`LLM_API_KEY` / `GEMINI_API_KEY` also accepted for one key) |
| `GROQ_API_KEY` | none | Optional fallback when every Gemini key is rate-limited |
| `OPENROUTER_API_KEY` | none | Optional last fallback (free models) |
| `LLM_MODELS`, `GROQ_MODELS`, `OPENROUTER_MODELS` | built in | Optional: override the model lists (comma-separated) |
| `LLM_DEBUG` | off | Set to `1` to log which model and key compiled each rule |

Copy [.env.example](.env.example) to `.env` for local runs; `src/main.ts` loads it at start. On a host, set them as
environment variables. Without any key the service still runs, but every rule it has not seen before compiles to a rule
that never matches.

### Deploying

- Build command: `npm ci --include=dev && npm run build`. TypeScript is a dev dependency, so the install must include dev
  dependencies. [railway.json](railway.json) sets this up for Railway (one replica, never sleeping, `/health` check).
- Start command: `npm start` (runs `dist/main.js`).
- Run **exactly one instance** and keep it **always on**. Every night lives in memory: a second
  instance would split the nights between processes, and a restart or sleep wipes every night in progress.

## Test

```bash
npm run typecheck   # type-checks src/ and test/
npm test            # unit and integration tests (vitest), no server needed
```

`test/b/compiler.live.test.ts` calls the LLM for real and is skipped when no key is set.

Replay the practice night against a running service:

```bash
BASE_URL=http://localhost:3000 npm run replay                    # bash
$env:BASE_URL="http://localhost:3000"; npm run replay            # PowerShell
```

The replay sends every delivery of [test/fixtures/night0.json](test/fixtures/night0.json),
including the out-of-order wave, and compares every graded field with the expected answer.

## Architecture

The code is a layered pipeline. Each layer only calls the one below it.

```
main.ts ──► server.ts ──► session.ts ──► pipeline.ts ──► ledger.ts
 start       HTTP          ordering        decision         money
                           │                 │
                           ▼                 ▼
                       validate.ts        rules/   (compile + evaluate)
```

| File | Responsibility |
|---|---|
| [src/main.ts](src/main.ts) | Process entry point: starts the server |
| [src/server.ts](src/server.ts) | Express app: raw body parsing, routes, JSON-only errors |
| [src/validate.ts](src/validate.ts) | Field-by-field validation → `MISSING_FIELD`, `INVALID_FIELD`, `UNKNOWN_TYPE` |
| [src/session.ts](src/session.ts) | `SessionStore`: one state per night, strict seq order, duplicates, gap give-up |
| [src/pipeline.ts](src/pipeline.ts) | The decision steps for one event: money in, frozen, funds, rules, hold capacity, freeze, apply |
| [src/ledger.ts](src/ledger.ts) | Available balances, holds, hold capacity, freezes, analyst verdicts |
| [src/rules/](src/rules/) | Rules engine: compiles the English rules and evaluates them |
| [src/state.ts](src/state.ts) | Per-night state types |
| [src/contracts.ts](src/contracts.ts) | Types shared with the rules engine |
| [src/explain.ts](src/explain.ts) | The `explanation` text of money events |
| [src/time.ts](src/time.ts), [src/util.ts](src/util.ts) | Timestamp and JSON helpers |

### Rules engine ([src/rules/](src/rules/))

Each rule arrives as spoken English. [compiler.ts](src/rules/compiler.ts) turns it into an exact rule:

1. [prompt.ts](src/rules/prompt.ts) gives the model the whole keyword table (generated from the same
   [keywords.ts](src/rules/keywords.ts) table the engine computes from), the desk's wording conventions and worked examples.
2. [llm.ts](src/rules/llm.ts) asks Gemini at temperature 0 for JSON. Free-tier keys are rate-limited per model and key,
   so it rotates over every (model, key) pair, then Groq and OpenRouter, skipping any pair that is cooling down.
3. [normalize.ts](src/rules/normalize.ts) checks the JSON and repairs look-alike feature names (the time window decides
   the keyword, e.g. 60 minutes is `f.out_cnt_60m`). [fallback.ts](src/rules/fallback.ts) re-reads the outcome
   (decision, reason, freeze, stop) straight from its fixed wording. [crosscheck.ts](src/rules/crosscheck.ts) requires
   every number and quoted string of the text to appear in the rule, and asks the model again once if not.
4. Results are cached by text, all rules of a ruleset compile in parallel, and a 5.5 s deadline applies. A rule that
   cannot be compiled never matches, so the service never answers `422`.

[evaluator.ts](src/rules/evaluator.ts) runs the compiled rules: [conditions.ts](src/rules/conditions.ts) has the strict
operators, [facts.ts](src/rules/facts.ts) the built-in facts and [features.ts](src/rules/features.ts) one generic engine
for all 49 `f.*` features.

How correctness under load is kept:

- **One night, one event at a time.** Each night has its own queue, processed strictly in `seq`
  order whatever the arrival order. A burst of concurrent requests for one account is therefore
  applied one by one, so the bank never approves more than the balance.
- **Money is synchronous.** Nothing can run between reading a balance and writing it.
- **Nights are isolated.** Every piece of state lives inside its night's session object.

## Decisions where the specification leaves room

| Situation | What the service does | Why |
|---|---|---|
| A duplicate arrives with a different `received_at` | Treated as the same event; key order is ignored too | A re-delivery can be received at a different time; the event itself is unchanged |
| `type` is not a string (e.g. `5`) | `400 INVALID_FIELD` | It is a field of the wrong type; `UNKNOWN_TYPE` is kept for unknown names |
| `received_at` earlier than `ts` | `400 INVALID_FIELD` | The specification guarantees it never happens, so it is an impossible value |
| Several `seq` in a row are missing | All of them are given up together, one `gap_timeout_ms` after the first later event arrived | Waiting once per missing event could exceed the 8-second request limit |
| Later events arrive while waiting for a gap | The gap timer is not restarted | The wait is measured from when the gap was first seen |
| A ruleset arrives (`SESSION_START`, `RULES_UPDATE`) | Compiling starts on arrival; the ACK does not wait; the next money event waits for it | Saves time against the 8-second limit for the events queued behind it |
| A ruleset cannot be compiled | Answered with the normal ACK; rules that cannot be compiled never match | The expected answer is always the ACK, so `422` would only lose marks |
| The default decision is `HOLD` | It uses hold capacity like a rule's `HOLD` | Hold capacity applies to any final `HOLD` |
| A bug throws while processing an event | That `seq` answers `500`; the night continues | One bad event must not block the rest of the night |
| Several matching rules do not stop evaluation | The strictest decision wins (`DECLINE` > `HOLD` > `APPROVE`); `matched_rules` lists all of them | A later rule must be able to escalate an earlier `HOLD`; a `stop` rule prevents it |
| Their `reason_codes` | Only the reasons of matched rules with the winning decision, in order, without repeats | Organizer clarification |

## Project layout

```
src/                 the service (the only code that is built and deployed)
src/rules/           the rules engine
test/a/              tests for the service
test/b/              tests for the rules engine (compiler.live.test.ts calls the LLM)
test/fixtures/       Night 0, the practice night with expected answers
test/replayNight0.ts replays a night against a running service
tsconfig.json        build: src/ → dist/
tsconfig.test.json   type-check: src/ and test/
```
