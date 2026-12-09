# The factory

The factory builds [things-we-share/picnic](https://github.com/things-we-share/picnic) from its GitHub issues.
People write the requirements in OpenSpec and slice them into issues. The factory takes one issue at a time, has a coding agent build it, checks the result, and opens a pull request.
People review and merge. The factory never merges.

## Rules

1. **GitHub issues are the only input.** No chat. Everything a developer wants the factory to know goes in an issue or a comment on one.
2. **Picnic's rules win.** The coder reads picnic's `AGENTS.md`, `ARCHITECTURE.md`, `CODING_STANDARDS.md` and the OpenSpec change the issue links to. The pull request follows picnic's template.
3. **One job at a time, finishing before starting.** Each tick the factory first reviews an open PR that has new commits, and only then starts the next issue. An issue waiting for answers leaves the queue.
4. **Questions go in the issue, all at once.** The coder builds everything a question does not block, then asks all its questions in one comment and the issue pauses. Small and technical choices it makes itself and lists under "Decisions" in the PR.
5. **Every run ends in a PR.** A pass is ready for review. Anything else is a draft that shows the progress so far, with what is still failing.
6. **Every PR gets a fresh review.** Major findings on the factory's own PRs go to a fresh fixer, and the PR is reviewed again. Minor findings are only reported.
7. **The checks are not hidden.** The acceptance criteria are in the issue and the scenarios are in OpenSpec. The coder can see both.

## An issue's life

```
 a person adds ready-for-agent
        │   (the factory only takes issues whose blockers are all closed;
        │    until then it labels them `blocked`, and takes the label off after)
        ▼
 factory:in-progress ──► coder ──► picnic's checks ──► browser validator
        │                  ▲              │ fail              │ fail
        │                  └──────────────┴───────────────────┘  (up to 3 rounds, same session)
        │
        ├─ coder has questions ─► one comment with all of them, draft PR
        │                         factory:needs-feedback
        │                         a person replies ─► back to ready-for-agent
        │
        ├─ everything passes ───► PR ready for review, comment on the issue, labels removed
        │
        ├─ rounds run out ──────► draft PR listing what still fails, labels removed
        │                         (re-add ready-for-agent to send it back)
        │
        └─ crash or box problem ► comment with the error, labels removed
```

`ready-for-agent` is picnic's own label. The factory adds `factory:in-progress`, `factory:needs-feedback` and `blocked`.
Each issue gets the branch `factory/issue-<n>`. When an issue comes back after feedback or a failed run, the factory continues on that branch, and the coder reads the whole discussion on the issue.

## One round

1. **Coder.** Claude Code, headless, in the factory's clone of picnic. Round 1 gets the issue, its discussion, and pointers to the docs and the spec ([prompt](src/build/coder.ts)). Later rounds resume the same session and get only the failures. It finishes with a structured report: done or needs feedback, the questions, and the parts of picnic's PR template.
2. **Checks.** The same commands as picnic's CI: `pnpm install --frozen-lockfile`, `pnpm check`, `pnpm test:e2e` ([checks](src/build/checks.ts)). They stop at the first failure, and its output goes back to the coder.
3. **Validator.** A second agent opens the build on an emulated iPhone 15 in WebKit and judges each acceptance criterion as pass, fail or not checkable ([validator](src/build/validator.ts)). It can read the code for criteria about code. It cannot change anything. It exists because the coder writes picnic's e2e test itself, so a green test alone proves little.

A round passes when the checks pass, the app loads cleanly, and no criterion fails. "Not checkable" items, such as a check on a real phone, go under "Not checked" in the PR.

## The review loop

It is driven by pull requests, not issues. It runs on every open PR on picnic that is not a draft, people's PRs included, once for each new head commit.

```
 PR opened, or new commits pushed
        │
        ▼
 reviewer (fresh, read-only) ──► one comment: summary, major findings, minor findings folded away
        │
        ├─ no major findings ──────────────► done; a person reviews and merges
        ├─ a person's PR ──────────────────► done; the factory never pushes to branches it did not open
        ├─ factory PR, fewer than 3 fixes ─► fixer (fresh) ─► picnic's checks ─► push ─► new commit ─► reviewed again
        │                                     (one retry in the same session if the checks fail;
        │                                      still failing: the PR goes back to draft)
        └─ factory PR, 3 fixes done ───────► the comment hands it to a person
```

- **Reviewer** ([reviewer](src/review/reviewer.ts)): follows picnic's own `.agents/skills/code-review` skill, on its two axes: Standards (picnic's documented rules plus its smell baseline) and Spec (the issue the PR closes, and its OpenSpec change). It sees the earlier rounds on the PR, so it can check fixes and accept good disputes. It never sees the coder's own account of the work.
- **Major** means: a requirement, scenario or criterion missed; a bug or lost data; a broken rule from picnic's docs that matters (package boundaries, validation at the boundary, strict TypeScript, mocking Picnic's own modules, a required test missing, unrequested behaviour); or a security or privacy problem. Everything else is minor. When in doubt, minor.
- **Fixer** ([fixer](src/review/fixer.ts)): starts fresh each round and gets only the major findings. It fixes exactly those, or disputes one with a reason instead of changing code.
- **The review is a formal GitHub review, with labels.** Major findings: "Request changes", with a line comment on each problem where GitHub allows one, and the `factory:changes-requested` label. No major findings: a plain review, the factory's earlier change requests dismissed, the label removed. GitHub does not let an account request changes on its own PR, so on the factory's PRs (opened by `foundersone`) the review is a plain review and the label carries the state; a second GitHub account for the reviewer would allow a real "Request changes" there too.
- **Picnic's labels, from docs/agents/issue-tracker.md.** The reviewer adds `review:dependency`, `review:schema` or `review:data-store` to the PR when it qualifies (they stay as a record), and `needs-human:*` to the issue for an action only a person can take, each with its reason in the review. It never sets `merge:hold`, which is a maintainer's call.
- **What teammates say on a PR drives the loop.** The reviewer and the fixer read every review, line comment and comment people leave on the PR. A teammate's request that the code does not meet yet is a major finding, so the fixer acts on it. A new comment or review from a person queues a fresh review, even with no new commit.
- To ask for another review without a new commit, add the `factory:review` label to the PR. The factory removes it when the review starts.
- **The fixer's last task is the PR description.** Picnic squashes, so the description becomes the commit message on main. The fixer rewrites it to describe the whole PR as it is after the fix (dropping steps already done, adding what changed), and the factory puts it on the PR in picnic's template. People's PRs are never touched.
- The fixer answers each finding with fixed, disputed (it thinks the finding is wrong, with a reason) or blocked (right, but a command it needed was refused). A blocked fix stops the loop: that is a factory problem, and a person takes over.
- The loop keeps its state in hidden markers in the factory's PR comments: which commits were reviewed and how many fix rounds ran.
- The behaviour validator does not run again after a fix. Picnic's checks, including the e2e test, do.

## Layout

```
connectors/github/   issues, labels, comments and PRs through the gh CLI
src/
  main.ts            config and the poll loop (npm start)
  runner.ts          one issue: claim, branch, loop, push, PR, comment
  issue.ts           reads the spec link, acceptance criteria and discussion from an issue
  report.ts          the PR body (picnic's template) and the issue comments
  workspace.ts       the factory's clone of picnic: branch, commit, push
  config.ts          environment variables (.env.example)
  build/
    loop.ts          coder → checks → validator, up to MAX_ROUNDS
    coder.ts         coder prompt, tools and report
    checks.ts        picnic's own checks
    validator.ts     the browser agent and its report
    agent.ts         runs the Claude Code CLI headless
    proc.ts          child processes and their environment
    serve.ts         serves the built app on a free port
  review/
    loop.ts          review → fix → review, per PR, with its state in PR comments
    reviewer.ts      reviewer prompt and report (major/minor findings)
    fixer.ts         fixer prompt and report (fixed/disputed)
  status.ts          what the factory is doing now, and the on/off switch
  dashboard/         the dashboard page and its small server
  supervisor.ts      runs the factory and the CEO, restarts them on request
  ceo/               the CEO agent (see "The CEO")
scripts/supervise.ts npm run supervise: factory + CEO under the supervisor
scripts/watch.ts     the dashboard in the terminal (npm run watch)
scripts/demo/        npm run demo: the dashboard with pretend agents
scripts/doctor.ts    checks the box can run the factory, without calling a model
```

The factory keeps no database. GitHub holds the state: labels, comments, branches and PRs.
Each run writes every prompt and report to `$FACTORY_WORK_DIR/runs/issue-<n>-<time>/`, so a run can be assessed afterwards.

## Running it

It runs in this container, in a tmux session called `factory`. `FACTORY_WORK_DIR` (default `~/factory-work`) holds the clone of picnic, the agents' home, the run logs, `factory.log` and the on/off switch.
Picnic needs Node 24. The box has Node 22, so Node 24 is installed in `~/.local/opt/node24` and put on the PATH for product commands only.

```
npm ci
cp .env.example .env      # agent credentials, CODER_SANDBOX, ONLY_ISSUES
npm run doctor            # no model calls: Node 24, sandbox, picnic's checks, serving the build
npm run up                # factory + CEO + watchdog, kept running; see "Hands-off"
npm run watch             # the dashboard
npm run down              # stop everything, and keep it stopped
npm run once              # alternatively: one tick, even when switched off, then exit
npm run issues -- ready   # what the factory would take next
```

### Switching it on

The factory always starts **off**. Off, it still watches the queue, but it starts nothing.
Turn it on and off from the dashboard. The switch survives restarts. Turning it off lets the current job finish.
It cannot be turned on while something blocks it, such as missing agent credentials; the dashboard says what.

`ONLY_ISSUES=4` (or `4,5`) limits the factory to those issues and their PRs. Use it for the first runs: eight issues are already `ready-for-agent`, and without it the factory works through all of them.

### Dashboard

In a terminal on the box (the easy way over SSH):

```
cd <this repo> && npm run watch      # o: turn on/off (asks first), q: quit
```

In a browser: `http://127.0.0.1:4870` (`DASHBOARD_PORT`). To see it with pretend work, no model and no GitHub: `npm run demo`, then `DASHBOARD_PORT=4871 npm run watch`. Both show:

- whether the factory is off, on and idle, or working, and the switch;
- the job now: the issue or PR, its step (coder, checks, validator; or reviewer, fixer, checks), the round, how long it has taken, and a live feed of what the agent is doing (files read and edited, commands, browser actions);
- **agents**: every Claude Code run of the factory's, colour-coded by role (coder, validator, reviewer, fixer), with PID, project, model, elapsed time, a context bar (green, amber from 50%, red from 80%), turns, tool calls, cost and its last action;
- **this box**: every other Claude Code session in the container (the team's agents too), with PID, folder, model, elapsed time, when it was last active, and its context, read from its transcript;
- the queue: ready issues, issues waiting for answers, PRs to review;
- finished jobs with their outcome and link, and recent events.

The web page listens on 127.0.0.1 inside the container, which has its own network, so an SSH tunnel to the host does not reach it. Use `npm run watch`, or VS Code's Ports panel if you are attached to the container.
Do not set `DASHBOARD_HOST=0.0.0.0` on a network you do not trust: the switch has no login.

Each agent's full event stream is saved next to its prompts and reports in the job's run folder, as `transcript-<step>-round-<n>.jsonl`.

### Hands-off

Nobody should have to restart the factory.

- **Restart requests.** When the CEO changes the factory's code, the supervisor restarts the factory between jobs (below, under "Restarts").
- **Crashes.** The supervisor starts a crashed factory or CEO again, after 5 s, 30 s, 2 min, then 5 min. More than 5 crashes in 30 minutes is a crash loop: it gives up, writes why in `$FACTORY_WORK_DIR/gave-up`, and the watchdog leaves it alone until someone runs `npm run up`. A clean exit (code 0) is a deliberate stop.
- **A missing supervisor.** The watchdog (tmux session `factory-watchdog`) checks every minute that the supervisor is running and starts it in tmux session `factory` if not. The supervisor in turn starts the watchdog again if it is gone. After `npm run down` or Ctrl-C (the file `$FACTORY_WORK_DIR/stopped`) the watchdog leaves things stopped.
- **The agent token.** The agents need `CLAUDE_CODE_OAUTH_TOKEN`. On this box it lives only in the user's shell. The first supervised start saves it to `$FACTORY_WORK_DIR/secrets/agent-token` (folder 0700, file 0600, this user only), and every later start reads it, so the watchdog, the CEO or a teammate's shell can start the factory. The agents already get this token in their environment, so the file widens nothing. A new token in the shell replaces the saved one on the next start.
- **What still needs a person.** A container restart ends every process, and the box has no cron, systemd or root to bring them back: after one, run `npm run up` once from any shell. A crash loop also waits for a person, on purpose.
- `npm run up` never cuts a job short: if a factory started some other way is busy, it says so and asks to be run again when idle (`--now` overrides).

## The CEO

A second agent that watches the factory and steps in only for big problems. It runs next to the factory ([src/ceo](src/ceo)), in the same checkout.

**What it watches.** Every 30 s it reads `/api/status`. A look is due every `CEO_INTERVAL_MS` (15 min), or 30 s after a job finishes. Before it calls a model it checks, in code, whether anything happened since its last look: a finished job, a new or updated report in `runs/`, new lines in `factory.log`, new events, the factory going up or down, a change of step. Growing transcripts do not count. Nothing new: no model call.
A look is a headless Claude Code run in the factory checkout. It gets the status, the new runs' reports and prompts, the new `factory.log` lines, the factory's recent commits and its own last looks. It can read the transcripts in `runs/` (`--add-dir`), the factory's code, read-only git, `gh issue/pr view/list` (including what teammates say on PRs and issues), `curl` of the status, `npx tsc --noEmit` and `npx vitest run`. It answers `healthy`, `watch` or `intervene`, with a summary and observations in plain English.

**The bar.** Major, step in: the factory itself is broken in a way that wastes rounds, loses information, blocks work or puts junk in a PR. The prompt lists the real cases from picnic #4 and PR #18 (an agent passing too little to the next, a fixer that could not delete files, a crash marker that blocked a PR for good, browser snapshots committed, a PR stuck with no new commit, a process fix that undid the fixer's `git rm`, a teammate's review that never reached the agents). Minor, leave it: one minor finding, a flaky check, a slow run, PR wording, anything about the product. Product quality is the reviewer's job. When unsure it says `watch` and looks once more next time, even if nothing new happened.

**What it may change.** Only the factory's own code, only with `intervene`, one problem per change. Then the CEO loop, in code:
1. reverts anything changed without `intervene`;
2. reverts changes to files it may never touch: `.env*` (not `.env.example`), keys, `src/ceo/`, the supervisor, `package.json`, the lockfile, `tsconfig.json`, `vitest.config.ts`, `.github/`, `.claude/`, the product;
3. holds a change that adds or removes a safety line (permission rules and `--tools`, the sandbox, env stripping and credentials, `ONLY_ISSUES`, the on/off switch): it is saved as a patch in `$FACTORY_WORK_DIR/ceo/proposals/` for a person, and reverted;
4. runs `npx tsc --noEmit` and `npx vitest run`, and reverts on failure;
5. commits as `CEO_GIT_AUTHOR` (problem, evidence, fix, "by the factory CEO agent"), pushes the current branch, and asks for a restart.

It never changes picnic, never answers product questions, and never switches the factory on. If something is badly broken that it cannot fix (the same crash three times, say), it may switch the factory off and say why.

**Guardrails.** At most one change attempt per `CEO_MIN_CHANGE_INTERVAL_MS` (1 h); failed attempts count. It changes nothing when the checkout has uncommitted work (a teammate's) or is on `main`. `CEO_MODE=observe` makes it report only: no edit tools, no commits, no switching off. Like the coder, its shell is limited by prefix rules, which is not a real boundary: `npx vitest run` runs code it can write. The checks and the revert are what keep a bad change out.

**Restarts.** A restart request is the file `$FACTORY_WORK_DIR/restart-requested`. Under the supervisor, the factory checks it between jobs, never during one, and exits with code 75; the supervisor starts it again with the same environment (so the agent token carries over). The CEO also restarts after its own commit, to run the new code. Without the supervisor the factory only logs that a restart is pending.

**Running it.**

```
npm run up                                            # factory + CEO + watchdog (see "Hands-off")
npm run supervise -- --no-ceo                         # the factory alone, still restartable
npm run ceo                                           # the CEO alone, next to a factory started some other way
npm run ceo:once                                      # one look now, even if nothing is new
```

`npm run down` (or Ctrl-C in the `factory` session) stops both for good, and the watchdog leaves them stopped. A crash is restarted; a clean stop is not. The factory's output goes to `factory.log` as before, the CEO's to `$FACTORY_WORK_DIR/ceo/ceo.log`. Each look is a line in `ceo/log.jsonl`: time, verdict, summary, observations, change, what happened to it, commit. Both dashboards have a CEO section: last look, the verdict (green healthy, amber watch, red intervene), the summary, the last change with its commit, and "restart pending".

## Safety

- The coder and the validator get no factory variables and no GitHub credentials. The factory itself pushes and opens PRs, as `foundersone`.
- The reviewer can only read files and run read-only git commands.
- They run with their own HOME (`$FACTORY_WORK_DIR/agent-home`), so they do not use this box's `claude` or `gh` logins. They need `CODER_CLAUDE_CODE_OAUTH_TOKEN` or `CODER_ANTHROPIC_API_KEY`.
- Claude Code runs restricted: its file tools only reach the clone, and anything not pre-allowed is refused.
- **The OS sandbox cannot run in this container.** It needs user namespaces, which the container blocks, so with `CODER_SANDBOX=required` the factory refuses to start. With `CODER_SANDBOX=off`, the coder's shell is limited to `pnpm` and read-only `git` commands. That is not a real boundary: `pnpm check` runs scripts the coder can edit, and those scripts could read anything this user can, including the `gh` login. Fixing it means starting the container with user namespaces allowed, or running the coder in its own container.
- Picnic's e2e test uses port 4173. The factory sets `CI=1` so the test never reuses another app's server on that port, and stops with a box error if the port is busy.
