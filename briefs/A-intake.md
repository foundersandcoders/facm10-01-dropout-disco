# Brief A: Intake

Read `FACTORY.md` (sections 2, 6, 7) and `contracts/` first.

**You own:** `src/intake/`, `test/intake.test.ts`. Read-only everywhere else.
**You use:** db query helpers in `src/db/`, the bus in `src/bus.ts`, `prompts/intake-system.md`.

## Build
1. `debounce.ts`: per-chat timer. Resets on each event, fires after `DEBOUNCE_MS` of
   quiet or `DEBOUNCE_MAX_MS` since the first pending event. `flush()` fires immediately.
2. `classify.ts`: one model call with a forced tool whose input schema is `IntakeResult`.
   Build the context described in FACTORY.md section 7. Validate the output: every
   pending event id must appear in exactly one action (raise_decision excepted, see
   types.ts). On violation retry once, then default unassigned events to `ignore`.
3. `apply.ts`: apply each action in a single transaction.
   - `raise_decision`: next id `D<n>`, status `assumed`, chosen = default, history `raised`.
   - `confirm_decision`: status `confirmed`, history `confirmed`.
   - `correct_decision`: update chosen, status `confirmed`, history `corrected`.
   - `concern`: history `concern` (if decisionId is null, store as backlog with prefix "Concern:").
   - `conflict`: new decision, source `conflict`, status `contested`, chosen = "unchanged".
   - `backlog`, `scenario`: insert rows.
   - `question`: emit `answer`.
   - Mark events processed.
4. `specWriter.ts`: second model call, full-file rewrite of `product/SPEC.md`, then
   `git add` + `git commit` in the product repo. Emit `spec_changed`. Skip entirely if no
   action changed product behaviour. A `conflict` never changes the spec.
5. Emit `decision_raised` (one event for all decisions raised in the batch),
   `decision_updated`, `conflict_raised` as appropriate.

## Test
`test/intake.test.ts` replays `test/transcripts/basic.jsonl` in its batches with the
real model, and asserts against `basic.expected.md`: action types per event id, and
final decision states. Assert on types and ids, not on wording.
Also unit-test debounce and apply with a mocked classifier.

## Done when
Transcript test passes 3 runs in a row. If it is flaky, fix the prompt in
`prompts/intake-system.md` (you may edit that file) and report what you changed.
