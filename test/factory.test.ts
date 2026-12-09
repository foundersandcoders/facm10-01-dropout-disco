import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { GitHubIssues, Issue } from '../connectors/github/index.js';
import { InfraError, runChecks, type ChecksOutcome } from '../src/build/checks.js';
import { buildCoderPrompt, checkCoderReport, coderArgs, type Coder, type CoderReport } from '../src/build/coder.js';
import { runIssueLoop, type LoopDeps } from '../src/build/loop.js';
import { checkReport, type Validator, type ValidatorReport } from '../src/build/validator.js';
import { parseCriteria, parseSpecPath, toWorkItem, type WorkItem } from '../src/issue.js';
import { prBody, questionsComment } from '../src/report.js';
import { createRunner } from '../src/runner.js';
import { FactoryStatus } from '../src/status.js';
import type { Workspace } from '../src/workspace.js';

const ISSUE_BODY = `Spec: openspec/changes/add-first-build-personal-list/

Reviewed spec commit [\`25e3fa7\`](https://example.com).

## What to build

Create **Festival weekend** and reopen it.

## Acceptance criteria

- [ ] Show Home and a control to create a list.
- [x] Trim the list name.

## OpenSpec references

- [ ] not a criterion
`;

const item: WorkItem = toWorkItem({ number: 5, title: 'Create and reopen a named personal list', body: ISSUE_BODY, url: 'u', labels: [] }, []);

const report = (over: Partial<CoderReport> = {}): CoderReport => ({
  status: 'done',
  summary: 'A person can create a list.',
  product: ['Home screen'],
  decisions: [],
  dependencies: [],
  differsFromSpec: [],
  ownerMustDo: [],
  notChecked: [],
  questions: [],
  ...over,
});

const okChecks: ChecksOutcome = { ok: true, results: [{ name: 'pnpm check', ok: true, output: '' }] };
const pass = (n: number): ValidatorReport => ({ browserWorked: true, smokeOk: true, smokeDetail: 'Home rendered, no console errors.', results: Array.from({ length: n }, (_, i) => ({ criterion: i + 1, verdict: 'pass', method: 'browser', observed: 'fine', evidence: '' })) });

function deps(o: { coder: CoderReport[]; checks?: ChecksOutcome[]; validation?: ValidatorReport[] }) {
  const prompts: { prompt: string; sessionId?: string }[] = [];
  const coder: Coder = {
    async run({ prompt, sessionId }) {
      prompts.push({ prompt, sessionId });
      return { report: o.coder.shift() ?? report(), sessionId: 'sess-1' };
    },
  };
  const validator: Validator = { validate: async () => o.validation?.shift() ?? pass(2) };
  const d: LoopDeps = {
    coder,
    checks: async () => o.checks?.shift() ?? okChecks,
    validator,
    maxRounds: 3,
    runDir: mkdtempSync(join(tmpdir(), 'factory-test-')),
  };
  return { d, prompts };
}

describe('issue parsing', () => {
  it('reads the spec path and only the acceptance criteria', () => {
    expect(parseSpecPath(ISSUE_BODY)).toBe('openspec/changes/add-first-build-personal-list/');
    expect(parseCriteria(ISSUE_BODY)).toEqual(['Show Home and a control to create a list.', 'Trim the list name.']);
  });
});

describe('coder prompt', () => {
  it('points at picnic docs and the spec, and allows questions', () => {
    const p = buildCoderPrompt(item);
    expect(p).toContain('AGENTS.md, ARCHITECTURE.md, CODING_STANDARDS.md');
    expect(p).toContain('openspec/changes/add-first-build-personal-list/');
    expect(p).toContain('pnpm check');
    expect(p).toContain('needs_feedback');
    expect(p).not.toContain('SPEC.md');
    expect(p).not.toContain('do not ask');
  });

  it('includes the issue discussion, labelling the factory', () => {
    const withTalk = { ...item, discussion: [{ author: 'foundersone', body: '<!-- factory -->\nBlue or green?', createdAt: 't1' }, { author: 'Voxoff', body: 'Green', createdAt: 't2' }] };
    const p = buildCoderPrompt(withTalk);
    expect(p).toContain('factory (you, in an earlier run)');
    expect(p).toMatch(/Voxoff, t2\nGreen/);
  });

  it('treats needs_feedback without questions as done, keeping the work', () => {
    const r = checkCoderReport({ ...report(), status: 'needs_feedback', questions: [] });
    expect(r.status).toBe('done');
    expect(r.notChecked.join(' ')).toContain('gave no questions');
  });

  it('tells the coder to delete through git and clean up', () => {
    const p = buildCoderPrompt(item);
    expect(p).toContain('git rm <path>');
    expect(p).toContain('delete every temporary file you made');
    const args = coderArgs({ sandbox: 'off' });
    expect(args[args.indexOf('--allowedTools') + 1]).toContain('Bash(git rm *)');
  });

  it('keeps the validator tool output out of the repo', async () => {
    const { validatorArgs } = await import('../src/build/validator.js');
    const args = validatorArgs('http://127.0.0.1:5/', { outputDir: '/tmp/out' }).join(' ');
    expect(args).toContain('"--output-dir","/tmp/out"');
  });

  it('limits unsandboxed Bash to pnpm and read-only git', () => {
    const args = coderArgs({ sandbox: 'off' });
    const allowed = args[args.indexOf('--allowedTools') + 1]!;
    expect(allowed).toContain('Bash(pnpm check)');
    expect(allowed).not.toMatch(/Bash,|Bash\(git push|Bash\(gh /);
  });
});

describe('issue loop', () => {
  it('passes in one round when checks and criteria pass', async () => {
    const { d } = deps({ coder: [report()] });
    const o = await runIssueLoop(item, '/repo', d, new AbortController().signal);
    expect(o).toMatchObject({ status: 'passed', rounds: 1 });
  });

  it('feeds check failures back into the same session', async () => {
    const failed: ChecksOutcome = { ok: false, results: [{ name: 'pnpm check', ok: false, output: 'TS2322 in list.ts' }] };
    const { d, prompts } = deps({ coder: [report(), report()], checks: [failed, okChecks] });
    const o = await runIssueLoop(item, '/repo', d, new AbortController().signal);
    expect(o).toMatchObject({ status: 'passed', rounds: 2 });
    expect(prompts[1]!.sessionId).toBe('sess-1');
    expect(prompts[1]!.prompt).toContain('TS2322 in list.ts');
  });

  it('feeds failed criteria back and gives up after the last round', async () => {
    const bad: ValidatorReport = { browserWorked: true, smokeOk: true, smokeDetail: '', results: [{ criterion: 1, verdict: 'fail', method: 'browser', observed: 'No create button.', evidence: 'Opened /, the header shows only "Picnic".' }, { criterion: 2, verdict: 'not_checkable', method: 'browser', observed: 'needs a phone', evidence: '' }] };
    const { d, prompts } = deps({ coder: [], validation: [bad, bad, bad] });
    const o = await runIssueLoop(item, '/repo', d, new AbortController().signal);
    expect(o.status).toBe('failed');
    expect(o.rounds).toBe(3);
    expect(o.failures).toEqual(['Criterion 1 ("Show Home and a control to create a list."): No create button.\n  Evidence: Opened /, the header shows only "Picnic".']);
    expect(prompts[2]!.prompt).toContain('No create button.');
    expect(prompts[2]!.prompt).toContain('Evidence: Opened /, the header shows only "Picnic".');
    expect(prompts[2]!.prompt).toContain('Do not make speculative changes');
  });

  it('passes on what the tester saw when the page does not load, not a generic sentence', async () => {
    const broken: ValidatorReport = { browserWorked: true, smokeOk: false, smokeDetail: 'Blank page. Console: TypeError: x is undefined at App.tsx:12', results: [] };
    const { d, prompts } = deps({ coder: [], validation: [broken, pass(2)] });
    await runIssueLoop(item, '/repo', d, new AbortController().signal);
    expect(prompts[1]!.prompt).toContain('TypeError: x is undefined at App.tsx:12');
  });

  it('stops for feedback as soon as the coder has questions', async () => {
    const q = report({ status: 'needs_feedback', questions: [{ question: 'Newest first?', options: ['Yes', 'No'], recommendation: 'Yes' }] });
    const { d, prompts } = deps({ coder: [q] });
    const o = await runIssueLoop(item, '/repo', d, new AbortController().signal);
    expect(o.status).toBe('needs_feedback');
    expect(prompts).toHaveLength(1);
  });
});

describe('validator report', () => {
  it('needs exactly one result per criterion', () => {
    expect(() => checkReport({ smokeOk: true, results: [] }, 1)).toThrow(/criterion 1/);
    expect(checkReport({ smokeOk: true, results: [{ criterion: 1, verdict: 'pass', method: 'code', observed: 'ok' }] }, 1).results).toHaveLength(1);
  });
});

describe('checks', () => {
  it('stops at the first failure with its output', async () => {
    const calls: string[] = [];
    const runCmd = async (_c: string, args: string[]) => {
      calls.push(args.join(' '));
      const fail = args[0] === 'check';
      return { code: fail ? 1 : 0, stdout: fail ? 'lint error' : '', stderr: '', timedOut: false, aborted: false };
    };
    const o = await runChecks('/repo', new AbortController().signal, { env: {}, timeoutMs: 1000, runCmd, isPortFree: async () => true });
    expect(o.ok).toBe(false);
    expect(calls).toEqual(['install --frozen-lockfile', 'check']);
    expect(o.results[1]!.output).toContain('lint error');
  });

  it('blames the box, not the coder, when the e2e port is taken', async () => {
    const runCmd = async () => ({ code: 0, stdout: '', stderr: '', timedOut: false, aborted: false });
    await expect(runChecks('/repo', new AbortController().signal, { env: {}, timeoutMs: 1000, runCmd, isPortFree: async () => false })).rejects.toBeInstanceOf(InfraError);
  });
});

describe('reporting', () => {
  it('fills the picnic PR template and marks drafts', () => {
    const body = prBody(item, { status: 'failed', rounds: 3, coder: report(), checks: okChecks, validation: pass(2), failures: ['Criterion 1: broken'] });
    expect(body).toContain('Draft from the factory');
    expect(body).toContain('Spec: openspec/changes/add-first-build-personal-list/\nIssue: Closes #5');
    expect(body).toContain('Dependencies:\n- None');
    expect(body).not.toContain('Generated with');
  });

  it('asks all questions in one numbered comment', () => {
    const c = questionsComment([{ question: 'A?', options: ['x', 'y'], recommendation: 'x' }, { question: 'B?', options: [], recommendation: '' }], null);
    expect(c).toContain('2 questions');
    expect(c).toContain('**1. A?**\n   A. x\n   B. y');
    expect(c).toContain('**2. B?**');
  });
});

describe('runner', () => {
  const issue: Issue = { number: 5, title: 'T', body: ISSUE_BODY, url: 'u', labels: ['ready-for-agent'] };

  function fakes(coderReport: CoderReport, hasWork = true, o: { on?: boolean; onlyIssues?: number[] | null } = {}) {
    const events: string[] = [];
    const github = {
      collectFeedback: async () => [],
      listOpenPullRequests: async () => [],
      getPrFeedback: async () => [],
      listWaiting: async () => [],
      listReady: async () => [issue],
      claim: async (n: number) => void events.push(`claim ${n}`),
      getComments: async () => [],
      askForFeedback: async (n: number, q: string) => void events.push(`ask ${n} ${q.split('\n')[0]}`),
      release: async (n: number) => void events.push(`release ${n}`),
      comment: async (n: number, b: string) => void events.push(`comment ${n} ${b.split('\n')[0]}`),
      upsertPullRequest: async (p: { draft: boolean }) => {
        events.push(`pr draft=${p.draft}`);
        return 'https://pr/1';
      },
    } as unknown as GitHubIssues;
    const workspace: Workspace = {
      dir: '/repo',
      prepare: async (b) => void events.push(`prepare ${b}`),
      checkoutPr: async () => {},
      commitAll: async () => true,
      hasWork: async () => hasWork,
      push: async (b) => void events.push(`push ${b}`),
    };
    const { d } = deps({ coder: [coderReport] });
    const review = { reviewer: { review: async () => ({ summary: '', findings: [], labels: [] }) }, fixer: { run: async () => { throw new Error('unused'); } }, checks: d.checks, maxFixRounds: 3 };
    const status = new FactoryStatus({ repo: 'o/r', stateFile: join(d.runDir, 'state.json'), onlyIssues: o.onlyIssues ?? null });
    if (o.on !== false) status.setOn(true);
    const runner = createRunner({ github, workspace, loop: d, review, runsDir: d.runDir, log: () => {}, status });
    return { runner, events, status };
  }

  it('opens a ready PR and releases the issue on a pass', async () => {
    const { runner, events } = fakes(report());
    await runner.tick(new AbortController().signal);
    expect(events).toEqual(['claim 5', 'prepare factory/issue-5', 'push factory/issue-5', 'pr draft=false', 'release 5', 'comment 5 Ready for review: https://pr/1']);
  });

  it('pushes a draft and asks once when the coder has questions', async () => {
    const q = report({ status: 'needs_feedback', questions: [{ question: 'A?', options: [], recommendation: '' }] });
    const { runner, events } = fakes(q);
    await runner.tick(new AbortController().signal);
    expect(events.slice(-2)).toEqual(['pr draft=true', 'ask 5 I have a question before I can finish this. Reply in one comment; "1: B, 2: my recommendation is fine" is enough. I carry on when someone replies.']);
  });

  it('starts nothing while off, but still reports the queue', async () => {
    const { runner, events, status } = fakes(report(), true, { on: false });
    expect(await runner.tick(new AbortController().signal)).toBeNull();
    expect(events).toEqual([]);
    expect(status.snapshot().queue.ready.map((i) => i.number)).toEqual([5]);
  });

  it('runs one tick while off when forced (npm run once)', async () => {
    const { runner } = fakes(report(), true, { on: false });
    expect(await runner.tick(new AbortController().signal, true)).toBe('#5');
  });

  it('ignores issues outside ONLY_ISSUES', async () => {
    const { runner, events } = fakes(report(), true, { onlyIssues: [4] });
    expect(await runner.tick(new AbortController().signal)).toBeNull();
    expect(events).toEqual([]);
  });

  it('records the finished job for the dashboard', async () => {
    const { runner, status } = fakes(report());
    await runner.tick(new AbortController().signal);
    const snap = status.snapshot();
    expect(snap.job).toBeNull();
    expect(snap.finished[0]).toMatchObject({ kind: 'issue', number: 5, outcome: 'PR ready after 1 round(s)', url: 'https://pr/1' });
  });
});

describe('validator browser', () => {
  it('treats a browser that did not start as a box problem, not a code failure', async () => {
    const { createValidator } = await import('../src/build/validator.js');
    const repo = mkdtempSync(join(tmpdir(), 'val-'));
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(repo, 'apps/web/dist'), { recursive: true });
    writeFileSync(join(repo, 'apps/web/dist/index.html'), '<div id="root"></div>');
    // A fake agent CLI that reports a dead browser.
    const bin = join(repo, 'fake.mjs');
    writeFileSync(bin, `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({type:'result',is_error:false,result:'',structured_output:{browserWorked:false,smokeOk:false,results:[{criterion:1,verdict:'not_checkable',method:'browser',observed:'WebKit is not installed'},{criterion:2,verdict:'not_checkable',method:'browser',observed:'same'}]}})+'\\n')\n`, { mode: 0o755 });
    const v = createValidator({ env: { ...process.env } as Record<string, string>, outputDir: join(repo, 'out'), timeoutMs: 10_000, bin });
    await expect(v.validate(item, repo, new AbortController().signal)).rejects.toBeInstanceOf(InfraError);
  });
});
