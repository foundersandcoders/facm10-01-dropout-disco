# Chat-driven software factory: master spec

## 1. What this is

A system that builds and keeps rebuilding one web app from a group chat. People in the
chat act as product owners. They never write or review code. The factory:

- reads every message, and turns instructions into changes to a written spec
- builds the app from the spec with a headless coding agent
- validates the build against scenarios the coding agent cannot see
- loops until the build passes or a round limit is hit
- posts a preview link, open product decisions, and conflicts back to the chat

Modelled on StrongDM's Software Factory: specs and hidden scenarios drive a
build-validate loop; humans stay upstream.

## 2. Rules that must hold

1. Chat messages never go straight to the coder. They change the spec; the spec drives builds.
2. The factory never blocks on a human. For any product question it takes a default,
   records it as an assumed decision, keeps building, and asks in the chat.
3. First reply acts: the first clear answer to a decision confirms it.
4. Later corrections stand: anyone can reopen any decision at any time. Nothing is locked.
5. Everything is heard: every inbound message is logged and classified. Ideas that are
   not instructions go to a backlog.
6. Debounce: messages are collected until the chat is quiet for `DEBOUNCE_MS`
   (default 90000), capped at `DEBOUNCE_MAX_MS` (default 300000), then processed as a batch.
7. Direct contradiction inside one batch is never resolved by the bot. It raises a
   conflict (a contested decision), keeps the current behaviour, and asks once.
8. Opinion is not correction. "Not sure about X" is a concern, logged against the
   decision. Only a clear instruction changes anything. When unsure, treat as concern.
9. Scenarios are hidden from the coder. They live outside the product repo and their
   text is never passed to the coder.
10. One build at a time.
11. Only senders in `ALLOWED_SENDERS` are acted on. Others are logged and ignored.

## 3. Target product (v1)

One mobile-first single-page web app: Vite + React + TypeScript, no backend, state in
localStorage. It lives in `product/`, a separate git repo, with `SPEC.md` at its root.
Widening the target later means changing the coder prompt and the validator, nothing else.

## 4. Architecture

```
Channel adapter -> events table -> Intake (debounce -> classify -> apply -> spec writer -> git commit)
                                        |
                                   event bus (FactoryEvent)
                                   /                    \
                        Build queue                     Reporter -> Channel adapter
                  coder -> validator -> (loop) -> preview
```

Modules talk only through the database and the typed event bus in `src/types.ts`.
Adding a component later means subscribing to the bus, not rewiring existing modules.

## 5. Repo layout

```
factory/
  FACTORY.md  contracts/  briefs/  prompts/
  src/
    types.ts            # contract, copied from contracts/types.ts
    bus.ts              # tiny typed EventEmitter over FactoryEvent
    config.ts           # env parsing
    main.ts             # wiring
    db/                 # schema.sql, client, queries        (orchestrator)
    channels/           # fake.ts, telegram.ts, whatsapp.ts  (agent C)
    reporter/           #                                    (agent C)
    intake/             #                                    (agent A)
    build/              #                                    (agent B)
  scenarios/            # runtime workspace for the validator agent; never inside product/
  preview/current/      # last passing build, served statically
  test/transcripts/
product/                # sibling folder, separate git repo, coder's whole world
```

## 6. State

SQLite, schema in `contracts/schema.sql`. Tables: events, decisions, decision_history,
backlog, scenarios, builds. The spec itself is `product/SPEC.md`, one git commit per change,
commit message = one-line summary plus the event ids that caused it.

## 7. Component behaviour

### Intake (agent A)
- Per batch, one model call with a forced tool schema returning `IntakeResult`.
  Context: the batch, the last 30 events, current SPEC.md, all decisions, open backlog.
  System prompt: `prompts/intake-system.md`.
- Apply actions to the database in order. Then, if any action changes product behaviour
  (`new_request`, `confirm_decision`, `correct_decision`, `raise_decision`, `scenario`
  with a spec note), make a second model call (the spec writer) that takes the current
  SPEC.md plus those actions and returns the full new SPEC.md. Commit it. Emit `spec_changed`.
- The spec has fixed sections: Summary, Requirements (numbered), Decisions (id, choice,
  status), Out of scope. The spec writer must not invent requirements.
- First message with no SPEC.md: treat `new_request` as the seed, write the first spec,
  and raise at most 3 decisions for the biggest ambiguities, each with a default.

### Build loop (agent B)
- `spec_changed` enqueues a build for that commit. If a build is running, the new one
  waits; when the running one finishes against an old commit it is marked `stale`,
  not reported as passed, and the next starts.
- Coder: headless coding agent, working directory `product/`, write access limited to
  that folder, no factory secrets in its environment. Prompt: read SPEC.md, make the app
  satisfy it, keep `npm run build` green, append any product assumption you had to make
  to `ASSUMPTIONS.md` as `- question | options | what I chose`.
- After the coder: ingest new lines of ASSUMPTIONS.md as `assumed` decisions and emit
  `decision_raised` for each.
- Validator: build and serve the app on a local port. Run a second headless agent with
  browser automation, working directory `scenarios/`, given the active scenarios and the
  URL. It must return a `ValidatorReport` as JSON. Score = passed / total.
- If score < `PASS_THRESHOLD` (default 0.8) and round < `MAX_ROUNDS` (default 3), run the
  coder again with only the `observed` text of each failure, never the scenario text.
- On pass: copy the build output to `preview/current/`, emit `build_finished` with
  `PREVIEW_URL`. On fail after the last round: emit `build_finished` with status failed.
- No scenarios yet: validator only checks the app builds, loads, and shows no console
  errors; that counts as a pass with score 1.

### Channels and reporter (agent C)
- `Channel` interface in types.ts. Implement `fake` (replays a JSONL transcript, prints
  outbound to stdout, supports a time multiplier) and `telegram` (long polling, group chat).
  `whatsapp` is a stub that throws "not implemented" with a comment on the chosen library.
- Every inbound message is written to `events` before anything else happens.
- Reporter subscribes to the bus and sends:
  - decision: `D7: Guest mode or login? Going with guest unless told otherwise.`
  - conflict: `Alex and Jo disagree on D9 (ticked items: bottom vs disappear). Which one? Keeping current behaviour for now.`
  - build pass: `Build 12 is live: <url>. Score 9/10. Changed: <spec commit summary>.`
  - build fail: `Build 12 failed after 3 rounds. Stuck on: <observed failures, short>.`
  - answers to direct questions.
- Noise limit: at most `MAX_OUTBOUND_PER_HOUR` (default 12) unprompted messages. Decisions
  raised in the same batch go out as one message. Answers to questions are exempt.

## 8. Config (.env)

`ANTHROPIC_API_KEY, INTAKE_MODEL, CHANNEL (fake|telegram|whatsapp), TELEGRAM_BOT_TOKEN,
ALLOWED_SENDERS, DEBOUNCE_MS, DEBOUNCE_MAX_MS, MAX_ROUNDS, PASS_THRESHOLD,
MAX_OUTBOUND_PER_HOUR, PRODUCT_DIR, PREVIEW_PORT, PREVIEW_URL, DB_PATH`

## 9. Build order

1. Orchestrator: package.json, tsconfig, config.ts, bus.ts, db client that applies
   schema.sql, typed query helpers for all six tables, empty `product/` git repo.
2. Agents A, B, C in parallel from their briefs.
3. Orchestrator: main.ts wiring, end-to-end check.

## 10. Done when

- `npm test` passes, including the intake transcript test (agent A).
- `CHANNEL=fake` with `test/transcripts/basic.jsonl` produces: a SPEC.md with commits,
  decisions D1 and D2 in the states given in `test/transcripts/basic.expected.md`,
  one backlog item, one scenario, at least one build row with a score, and the outbound
  messages printed to stdout.
- `CHANNEL=telegram` in a real group: a texted idea ends with a preview link in the chat.

## 11. Out of scope for v1

Docker sandboxing, per-build preview URLs, multiple products, digital twins of
third-party services, WhatsApp (stub only), auth beyond the sender allowlist.
