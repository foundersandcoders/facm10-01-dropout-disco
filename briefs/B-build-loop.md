# Brief B: Build loop

Read `FACTORY.md` (sections 2, 3, 7) and `contracts/` first.

**You own:** `src/build/`, `scenarios/`, `preview/`, `test/build.test.ts`. Read-only elsewhere.

## Build
1. `queue.ts`: implements `BuildQueue`. Subscribes to `spec_changed`. One build at a
   time, stale handling as in FACTORY.md section 7. Persist every state change to `builds`.
2. `coder.ts`: runs the headless coding agent with cwd = `PRODUCT_DIR`. Check the
   current docs for the non-interactive invocation and for how to restrict file access
   to one directory. Strip factory env vars from the child process. Hard timeout 15 min.
   First build on an empty repo: the prompt also tells it to scaffold Vite + React + TS.
3. `assumptions.ts`: diff `ASSUMPTIONS.md` since the last build, insert each new line
   as a decision (source `coder`, status `assumed`), emit `decision_raised`.
4. `validator.ts`: `npm ci && npm run build` in the product repo, serve the output on a
   free port, write active scenarios to `scenarios/current.json`, run a second headless
   agent with browser automation and cwd = `scenarios/`. It must print one JSON object
   matching `ValidatorReport`. Parse strictly; one retry on invalid JSON. Kill the server after.
5. `loop.ts`: coder -> assumptions -> validator, repeat per FACTORY.md. Feedback to
   the coder is only the `observed` strings of failed results. Never pass scenario
   title, steps, or expected text to the coder.
6. `preview.ts`: on pass, replace `preview/current/` with the build output and serve it
   on `PREVIEW_PORT` for the life of the process. `PREVIEW_URL` comes from config
   (the human runs the tunnel).
7. Emit `build_started` and `build_finished`. `summary` = the spec commit message.

## Test
`test/build.test.ts`: with a hand-written SPEC.md for a counter app and two scenarios
(one that should pass, one that fails until the coder fixes it), the loop ends `passed`
within 3 rounds and `preview/current/index.html` exists. Mock the agents for the
queue/stale unit tests.

## Done when
Tests pass, and a grep of the coder prompts built during a run shows no scenario text.
