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
        │   (the factory only takes issues whose blockers are all closed)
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

`ready-for-agent` is picnic's own label. The factory adds `factory:in-progress` and `factory:needs-feedback`.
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
tmux new-session -d -s factory 'npm start 2>&1 | tee -a ~/factory-work/factory.log'
tmux attach -t factory    # watch the log; Ctrl-b d to leave it running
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

## Safety

- The coder and the validator get no factory variables and no GitHub credentials. The factory itself pushes and opens PRs, as `foundersone`.
- The reviewer can only read files and run read-only git commands.
- They run with their own HOME (`$FACTORY_WORK_DIR/agent-home`), so they do not use this box's `claude` or `gh` logins. They need `CODER_CLAUDE_CODE_OAUTH_TOKEN` or `CODER_ANTHROPIC_API_KEY`.
- Claude Code runs restricted: its file tools only reach the clone, and anything not pre-allowed is refused.
- **The OS sandbox cannot run in this container.** It needs user namespaces, which the container blocks, so with `CODER_SANDBOX=required` the factory refuses to start. With `CODER_SANDBOX=off`, the coder's shell is limited to `pnpm` and read-only `git` commands. That is not a real boundary: `pnpm check` runs scripts the coder can edit, and those scripts could read anything this user can, including the `gh` login. Fixing it means starting the container with user namespaces allowed, or running the coder in its own container.
- Picnic's e2e test uses port 4173. The factory sets `CI=1` so the test never reuses another app's server on that port, and stops with a box error if the port is busy.
