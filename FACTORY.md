# The factory

The factory builds [things-we-share/picnic](https://github.com/things-we-share/picnic) from its GitHub issues.
People write the requirements in OpenSpec and slice them into issues. The factory takes one issue at a time, has a coding agent build it, checks the result, and opens a pull request.
People review and merge. The factory never merges.

## Rules

1. **GitHub issues are the only input.** No chat. Everything a developer wants the factory to know goes in an issue or a comment on one.
2. **Picnic's rules win.** The coder reads picnic's `AGENTS.md`, `ARCHITECTURE.md`, `CODING_STANDARDS.md` and the OpenSpec change the issue links to. The pull request follows picnic's template.
3. **One issue at a time.** The next one starts when the current one has a PR or is waiting for answers.
4. **Questions go in the issue, all at once.** The coder builds everything a question does not block, then asks all its questions in one comment and the issue pauses. Small and technical choices it makes itself and lists under "Decisions" in the PR.
5. **Every run ends in a PR.** A pass is ready for review. Anything else is a draft that shows the progress so far, with what is still failing.
6. **The checks are not hidden.** The acceptance criteria are in the issue and the scenarios are in OpenSpec. The coder can see both.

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
scripts/doctor.ts    checks the box can run the factory, without calling a model
```

The factory keeps no database. GitHub holds the state: labels, comments, branches and PRs.
Each run writes every prompt and report to `$FACTORY_WORK_DIR/runs/issue-<n>-<time>/`, so a run can be assessed afterwards.

## Running it

```
npm ci
cp .env.example .env      # set CODER_CLAUDE_CODE_OAUTH_TOKEN or CODER_ANTHROPIC_API_KEY
npm run doctor            # no model calls: Node 24, sandbox, picnic's checks, serving the build
npm run once              # one pass: take one issue, then exit
npm start                 # keep going
npm run issues -- ready   # what the factory would take next
```

It runs in this container. `FACTORY_WORK_DIR` (default `~/factory-work`) holds the clone of picnic, the agents' home and the run logs.
Picnic needs Node 24. The box has Node 22, so Node 24 is installed in `~/.local/opt/node24` and put on the PATH for product commands only.

## Safety

- The coder and the validator get no factory variables and no GitHub credentials. The factory itself pushes and opens PRs, as `foundersone`.
- They run with their own HOME (`$FACTORY_WORK_DIR/agent-home`), so they do not use this box's `claude` or `gh` logins. They need `CODER_CLAUDE_CODE_OAUTH_TOKEN` or `CODER_ANTHROPIC_API_KEY`.
- Claude Code runs restricted: its file tools only reach the clone, and anything not pre-allowed is refused.
- **The OS sandbox cannot run in this container.** It needs user namespaces, which the container blocks, so with `CODER_SANDBOX=required` the factory refuses to start. With `CODER_SANDBOX=off`, the coder's shell is limited to `pnpm` and read-only `git` commands. That is not a real boundary: `pnpm check` runs scripts the coder can edit, and those scripts could read anything this user can, including the `gh` login. Fixing it means starting the container with user namespaces allowed, or running the coder in its own container.
- Picnic's e2e test uses port 4173. The factory sets `CI=1` so the test never reuses another app's server on that port, and stops with a box error if the port is busy.
