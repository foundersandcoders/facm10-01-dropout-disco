import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FACTORY_MARKER, type Comment, type Feedback, type GitHubIssues, type PullRequest } from '../connectors/github/index.js';
import type { ChecksOutcome } from '../src/build/checks.js';
import { buildFixerPrompt, type Fixer } from '../src/review/fixer.js';
import { fixMarker, prsToReview, readHistory, reviewComment, reviewMarker, reviewPr, type ReviewDeps } from '../src/review/loop.js';
import { buildReviewerPrompt, checkReview, type Finding, type Review } from '../src/review/reviewer.js';
import type { Workspace } from '../src/workspace.js';

const pr = (over: Partial<PullRequest> = {}): PullRequest => ({
  number: 20,
  title: 'Create and reopen a named personal list',
  body: 'Summary\n\nSpec: openspec/changes/x/\nIssue: Closes #5',
  url: 'https://pr/20',
  author: 'foundersone',
  headRefName: 'factory/issue-5',
  headRefOid: 'aaaaaaa1111111',
  baseRefName: 'main',
  isDraft: false,
  labels: [],
  ...over,
});

const finding = (severity: 'major' | 'minor', problem: string): Finding => ({ severity, axis: 'standards', file: 'apps/web/src/store.ts', line: 12, problem, why: 'rule 1', fix: 'parse at the boundary' });
const ok: ChecksOutcome = { ok: true, results: [] };
const bad: ChecksOutcome = { ok: false, results: [{ name: 'pnpm check', ok: false, output: 'lint error' }] };
const ours = (body: string): Comment => ({ author: 'foundersone', body: `${FACTORY_MARKER}\n${body}`, createdAt: 't' });

function harness(o: { review: Omit<Review, 'labels'> & { labels?: Review['labels'] }; checks?: ChecksOutcome[]; target?: PullRequest; comments?: Comment[]; feedback?: Feedback[] }) {
  const events: string[] = [];
  const reviews: { event: string; lines: number }[] = [];
  const labelled: string[] = [];
  const fixerPrompts: { prompt: string; sessionId?: string }[] = [];
  const target = o.target ?? pr();
  const github = {
    listOpenPullRequests: async () => [target],
    getPrComments: async () => o.comments ?? [],
    getPrFeedback: async () => o.feedback ?? [],
    getIssue: async (n: number) => ({ number: n, title: 'Issue', body: 'Spec: openspec/changes/x/', url: '', labels: [] }),
    commentPr: async (n: number, body: string) => void events.push(`comment ${n}: ${body.split('\n')[1]}`),
    submitReview: async (r: { pr: number; event: string; body: string; lineComments?: unknown[] }) => {
      events.push(`comment ${r.pr}: ${r.body.split('\n')[1]}`);
      reviews.push({ event: r.event, lines: r.lineComments?.length ?? 0 });
      return r.event;
    },
    dismissOwnChangeRequests: async () => 0,
    addLabels: async (n: number, ls: string[]) => void (ls.length && labelled.push(`${n}+${ls.join(',')}`)),
    removeLabels: async (n: number, ls: string[]) => void labelled.push(`${n}-${ls.join(',')}`),
    markPrDraft: async (n: number) => void events.push(`draft ${n}`),
    setPrBody: async (n: number, body: string) => void events.push(`body ${n}: ${body.split('\n')[0]} | ${body.includes('Issue: Closes #5') ? 'closes #5' : 'NO CLOSES'}`),
    clearReviewRequest: async (n: number) => void events.push(`clear ${n}`),
  } as unknown as GitHubIssues;
  const workspace: Workspace = {
    dir: '/repo',
    prepare: async () => {},
    checkoutPr: async (p, writable) => void events.push(`checkout ${p.number} writable=${writable}`),
    commitAll: async () => true,
    hasWork: async () => true,
    push: async (b) => void events.push(`push ${b}`),
  };
  const fixer: Fixer = {
    async run({ prompt, sessionId }) {
      fixerPrompts.push({ prompt, sessionId });
      events.push('fixer');
      return { report: { summary: 'Fixed.', responses: [{ finding: 1, action: 'fixed', note: 'now parsed' }], description: desc }, sessionId: 'fix-1' };
    },
  };
  const checks = o.checks ?? [ok];
  const deps: ReviewDeps = {
    github,
    workspace,
    reviewer: { review: async () => ({ labels: [], ...o.review }) },
    fixer,
    checks: async () => checks.shift() ?? ok,
    maxFixRounds: 3,
    runsDir: mkdtempSync(join(tmpdir(), 'review-test-')),
    log: () => {},
  };
  return { deps, events, fixerPrompts, github, target, reviews, labelled };
}

const signal = new AbortController().signal;
const desc = { summary: 'A person can read the version in the menu.', product: ['Version in the menu'], decisions: [], dependencies: [], differsFromSpec: [], ownerMustDo: [], checked: ['`pnpm check`: passed'], notChecked: [] };

describe('review loop', () => {
  it('sends only major findings to a fresh fixer, then pushes', async () => {
    const { deps, events, fixerPrompts, target } = harness({ review: { summary: 'Close.', findings: [finding('major', 'Reads storage without the schema.'), finding('minor', 'Rename x.')] } });
    await reviewPr(target, readHistory([]), deps, signal);
    expect(events).toEqual([
      'checkout 20 writable=true',
      'comment 20: **Factory review, round 1** (commit aaaaaaa)',
      'fixer',
      'push factory/issue-5',
      'body 20: A person can read the version in the menu. | closes #5',
      'comment 20: **Factory fix, round 1**',
    ]);
    expect(fixerPrompts[0]!.sessionId).toBeUndefined();
    expect(fixerPrompts[0]!.prompt).toContain('Reads storage without the schema.');
    expect(fixerPrompts[0]!.prompt).not.toContain('Rename x.');
  });

  it('does not fix when there are only minor findings', async () => {
    const { deps, events, target } = harness({ review: { summary: 'Fine.', findings: [finding('minor', 'Rename x.')] } });
    await reviewPr(target, readHistory([]), deps, signal);
    expect(events).not.toContain('fixer');
  });

  it("reviews people's PRs but never pushes to them", async () => {
    const human = pr({ headRefName: 'claude/custom-domain', author: 'jrans' });
    const { deps, events } = harness({ review: { summary: '', findings: [finding('major', 'Bug.')] }, target: human });
    await reviewPr(human, readHistory([]), deps, signal);
    expect(events).toEqual(['checkout 20 writable=false', 'comment 20: **Factory review, round 1** (commit aaaaaaa)']);
  });

  it('allows one more fix past the cap when a person adds factory:review', async () => {
    const past = [1, 2, 3].flatMap((r) => [ours(`${reviewMarker(`abc${r}`, r)}\nreview`), ours(`<!-- factory-fix round=${r} -->\nfix`)]);
    const asked = pr({ labels: ['factory:review'] });
    const { deps, events } = harness({ review: { summary: '', findings: [finding('major', 'Still wrong.')] }, target: asked });
    await reviewPr(asked, readHistory(past), deps, signal);
    expect(events).toContain('fixer');
  });

  it('stops fixing at the cap and hands over to a person', async () => {
    const past = [1, 2, 3].flatMap((r) => [ours(`${reviewMarker(`abc${r}`, r)}\nreview`), ours(`<!-- factory-fix round=${r} -->\nfix`)]);
    const { deps, events, target } = harness({ review: { summary: '', findings: [finding('major', 'Still wrong.')] } });
    await reviewPr(target, readHistory(past), deps, signal);
    expect(events).not.toContain('fixer');
    expect(events[1]).toContain('round 4');
  });

  it('retries the fixer once in its own session when checks fail, then drafts the PR if still red', async () => {
    const { deps, events, fixerPrompts, target } = harness({ review: { summary: '', findings: [finding('major', 'Bug.')] }, checks: [bad, bad] });
    await reviewPr(target, readHistory([]), deps, signal);
    expect(fixerPrompts[1]!.sessionId).toBe('fix-1');
    expect(fixerPrompts[1]!.prompt).toContain('lint error');
    expect(events).toContain('draft 20');
  });

  it('reviews again when a person adds factory:review, and clears the label', async () => {
    const asked = pr({ labels: ['factory:review'] });
    const h = harness({ review: { summary: '', findings: [] }, target: asked, comments: [ours(`${reviewMarker(asked.headRefOid, 1)}\nok`)] });
    const [pending] = await prsToReview(h.github);
    expect(pending?.pr.number).toBe(20);
    await reviewPr(asked, pending!.history, h.deps, signal);
    expect(h.events[0]).toBe('clear 20');
  });

  it('only picks non-draft PRs whose head commit is unreviewed', async () => {
    const reviewed = harness({ review: { summary: '', findings: [] }, comments: [ours(`${reviewMarker('aaaaaaa1111111', 1)}\nok`)] });
    expect(await prsToReview(reviewed.github)).toEqual([]);
    const draft = harness({ review: { summary: '', findings: [] }, target: pr({ isDraft: true }) });
    expect(await prsToReview(draft.github)).toEqual([]);
    const fresh = harness({ review: { summary: '', findings: [] } });
    expect((await prsToReview(fresh.github)).map((p) => p.pr.number)).toEqual([20]);
  });

  it('retries a commit whose review errored, and does not count it as a round', () => {
    const h = readHistory([ours(`${reviewMarker('abc', 0)}\nerror`)]);
    expect(h.reviews).toBe(0);
    expect(h.reviewedShas.has('abc')).toBe(false);
  });
});

describe('formal review and labels', () => {
  it('requests changes with line comments and labels for major findings', async () => {
    const h = harness({ review: { summary: '', findings: [finding('major', 'Reads storage without the schema.'), finding('minor', 'Rename x.')], labels: [{ label: 'review:schema', target: 'pr', reason: 'adds the 1.0 saved shape' }, { label: 'needs-human:peer-review', target: 'issue', reason: 'a teammate must check the runbook' }] } });
    await reviewPr(h.target, readHistory([]), h.deps, signal);
    expect(h.reviews[0]).toEqual({ event: 'REQUEST_CHANGES', lines: 1 });
    expect(h.labelled).toEqual(['20+factory:changes-requested', '20+review:schema', '5+needs-human:peer-review']);
  });

  it('clears the change request when nothing major is left', async () => {
    const h = harness({ review: { summary: 'Good.', findings: [] }, target: pr({ labels: ['factory:changes-requested'] }) });
    await reviewPr(h.target, readHistory([]), h.deps, signal);
    expect(h.reviews[0]).toEqual({ event: 'COMMENT', lines: 0 });
    expect(h.labelled).toEqual(['20-factory:changes-requested']);
  });

  it('only keeps labels from picnic vocabulary, and never merge:hold', () => {
    const r = checkReview({ summary: '', findings: [], labels: [{ label: 'merge:hold', reason: 'x' }, { label: 'review:dependency', reason: 'shadcn' }, { label: 'needs-human:rollback', reason: 'y' }] });
    expect(r.labels).toEqual([{ label: 'review:dependency', reason: 'shadcn', target: 'pr' }, { label: 'needs-human:rollback', reason: 'y', target: 'issue' }]);
  });
});

describe("teammates' feedback", () => {
  const jack: Feedback = { kind: 'review', author: 'jrans', state: 'COMMENTED', createdAt: '2026-12-02T17:02:50Z', body: 'Please use the shadcn Popover for the app menu.' };

  it('queues a review when a person said something after the last factory review', async () => {
    const reviewed = ours(`${reviewMarker('aaaaaaa1111111', 1)}\nok`);
    const h = harness({ review: { summary: '', findings: [] }, comments: [{ ...reviewed, createdAt: '2026-12-02T17:00:00Z' }], feedback: [jack] });
    expect((await prsToReview(h.github)).map((p) => p.pr.number)).toEqual([20]);
    const quiet = harness({ review: { summary: '', findings: [] }, comments: [{ ...reviewed, createdAt: '2026-12-02T17:05:00Z' }], feedback: [jack] });
    expect(await prsToReview(quiet.github)).toEqual([]);
  });

  it('gives the reviewer and the fixer the teammate words, and makes unmet requests major', async () => {
    const p = buildReviewerPrompt({ pr: pr(), item: null, history: [], feedback: [jack] });
    expect(p).toContain('jrans, review (COMMENTED)');
    expect(p).toContain('Please use the shadcn Popover for the app menu.');
    expect(p).toContain('is a MAJOR finding');
    expect(buildFixerPrompt(20, null, [finding('major', 'Menu is not a Popover.')], [jack])).toContain('Please use the shadcn Popover');
  });
});

describe('blocked fixer', () => {
  it('stops fixing once a fixer was blocked, and says why', async () => {
    const { deps, events, target } = harness({ review: { summary: '', findings: [finding('major', 'Delete the debug file.')] } });
    const blockedFixer: Fixer = { run: async () => ({ report: { summary: '', responses: [{ finding: 1, action: 'blocked', note: 'rm was refused' }], description: { ...desc, summary: '' } }, sessionId: null }) };
    await reviewPr(target, readHistory([]), { ...deps, fixer: blockedFixer }, signal);
    const fixNote = events.find((e) => e.includes('Factory fix'));
    expect(fixNote).toBeDefined();
    const history = readHistory([ours(`${fixMarker(1, true)}\n**Factory fix, round 1**`)]);
    expect(history.blocked).toBe(true);
    const again = harness({ review: { summary: '', findings: [finding('major', 'Delete the debug file.')] } });
    await reviewPr(again.target, history, again.deps, signal);
    expect(again.events).not.toContain('fixer');
  });

  it('shows the reviewer the PR description', () => {
    expect(buildReviewerPrompt({ pr: pr({ body: 'Checked: local build shows abc1234' }), item: null, history: [], feedback: [] })).toContain('Checked: local build shows abc1234');
  });
});

describe('prompts and comments', () => {
  it('reviewer follows picnic code-review skill and defines major', () => {
    const p = buildReviewerPrompt({ pr: pr(), item: null, history: [], feedback: [] });
    expect(p).toContain('.agents/skills/code-review/SKILL.md');
    expect(p).toContain('git diff origin/main...HEAD');
    expect(p).toContain('When in doubt, it is minor.');
  });

  it('fixer rewrites the PR description from the current one', () => {
    const p = buildFixerPrompt(20, null, [finding('major', 'X.')], [], 'Owner must do:\n- Delete the debug config');
    expect(p).toContain('Last task: update the PR description');
    expect(p).toContain('- Delete the debug config');
  });

  it('fixer may dispute instead of changing code', () => {
    expect(buildFixerPrompt(20, null, [finding('major', 'X.')])).toContain('"disputed"');
  });

  it('review comment folds minor findings away', () => {
    const c = reviewComment({ review: { summary: 'S.', findings: [finding('minor', 'Rename.')], labels: [] }, sha: 'abcdef123', round: 1, fixing: false, capReached: false, factoryPr: true });
    expect(c).toContain('**No major findings.**');
    expect(c).toContain('<details><summary>Minor (1): not acted on</summary>');
  });

  it('rejects a review with an unknown severity', () => {
    expect(() => checkReview({ summary: '', findings: [{ ...finding('major', 'x'), severity: 'critical' }] })).toThrow();
  });
});
