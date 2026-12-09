import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { FACTORY_MARKER, LABELS, type Comment, type GitHubIssues, type PullRequest } from '../../connectors/github/index.js';
import type { ChecksOutcome } from '../build/checks.js';
import type { Logger } from '../build/loop.js';
import { parseClosedIssue, parseSpecPath, toWorkItem, type WorkItem } from '../issue.js';
import { renderPrDescription } from '../report.js';
import type { Phase } from '../status.js';
import type { Workspace } from '../workspace.js';
import { buildFixerPrompt, buildFixerRetryPrompt, formatFinding, type FixReport, type Fixer } from './fixer.js';
import type { Finding, Review, Reviewer } from './reviewer.js';

/**
 * Review loop, driven by pull requests rather than issues:
 *
 *   PR opened or new commits ─► reviewer (fresh) ─► comment with all findings
 *        ▲                                              │ major findings, factory PR, under the cap
 *        └──────── push ◄── checks ◄── fixer (fresh) ◄──┘
 *
 * Minor findings are only reported. People's own PRs get the review but no fixer: the
 * factory does not push to branches it did not create.
 * State lives in hidden markers in the factory's PR comments: which commits were
 * reviewed, and how many fix rounds ran.
 */

export const reviewMarker = (sha: string, round: number) => `<!-- factory-review sha=${sha} round=${round} -->`;
export const fixMarker = (round: number, blocked = false) => `<!-- factory-fix round=${round}${blocked ? ' blocked' : ''} -->`;

export interface ReviewHistory {
  reviewedShas: Set<string>;
  /** When the factory last posted a review, or null. People's feedback after this asks for a new review. */
  lastReviewAt: string | null;
  reviews: number;
  fixes: number;
  /** A fixer was blocked: fixing again would fail the same way, so a person takes over. */
  blocked: boolean;
  /** The factory's review and fix comments, without markers, oldest first. For the next reviewer. */
  comments: string[];
}

export function readHistory(comments: Comment[]): ReviewHistory {
  const h: ReviewHistory = { reviewedShas: new Set(), lastReviewAt: null, reviews: 0, fixes: 0, blocked: false, comments: [] };
  for (const c of comments) {
    if (!c.body.startsWith(FACTORY_MARKER)) continue;
    const review = c.body.match(/<!-- factory-review sha=([0-9a-f]+) round=(\d+) -->/);
    const fix = /<!-- factory-fix round=\d+( blocked)? -->/.test(c.body);
    if (/<!-- factory-fix round=\d+ blocked -->/.test(c.body)) h.blocked = true;
    if (review) {
      // round=0 marks a commit the factory could not review (an error). It is neither a
      // round nor a review, so the commit is tried again (the runner limits that to once
      // per factory start, so a broken PR cannot loop).
      if (review[2] !== '0') {
        h.reviewedShas.add(review[1]!);
        h.reviews++;
        h.lastReviewAt = c.createdAt;
      }
    }
    if (fix) h.fixes++;
    if (review || fix) h.comments.push(c.body.replace(/<!--[^]*?-->/g, '').trim());
  }
  return h;
}

/** Factory PRs come from `factory/` branches; only those get a fixer. */
export const isFactoryPr = (pr: PullRequest) => pr.headRefName.startsWith('factory/');

export function reviewComment(o: { review: Review; sha: string; round: number; fixing: boolean; capReached: boolean; factoryPr: boolean; blocked?: boolean }): string {
  const majors = o.review.findings.filter((f) => f.severity === 'major');
  const minors = o.review.findings.filter((f) => f.severity === 'minor');
  const lines = [reviewMarker(o.sha, o.round), `**Factory review, round ${o.round}** (commit ${o.sha.slice(0, 7)})`, '', o.review.summary.trim(), ''];
  if (majors.length > 0) {
    const next = o.fixing
      ? 'A fixer is working on these now.'
      : o.blocked
        ? 'An earlier fixer was blocked, so the factory stops fixing. A person needs to look at these.'
        : o.capReached
        ? `The factory stops here after ${o.round - 1} fix round(s). A person needs to look at these.`
        : o.factoryPr
          ? ''
          : 'For the author: the factory does not push to branches it did not open.';
    lines.push(`**Major (${majors.length})** ${next}`.trim(), ...majors.map((f, i) => formatFinding(f, i + 1)), '');
  } else {
    lines.push('**No major findings.**', '');
  }
  if (o.review.labels.length > 0) {
    lines.push('**Labels**', ...o.review.labels.map((l) => `- \`${l.label}\`${l.target === 'issue' ? ' (on the issue)' : ''}: ${l.reason}`), '');
  }
  if (minors.length > 0) {
    lines.push(`<details><summary>Minor (${minors.length}): not acted on</summary>`, '', ...minors.map((f) => `- ${formatFinding(f, 0).replace(/^0\. /, '')}`), '', '</details>');
  }
  return lines.join('\n').trim();
}

export function fixComment(round: number, majors: Finding[], fix: FixReport, checksOk: boolean): string {
  const byNumber = new Map(fix.responses.map((r) => [r.finding, r]));
  const blocked = fix.responses.some((r) => r.action === 'blocked');
  const label = { fixed: 'Fixed', disputed: 'Disputed', blocked: 'BLOCKED' } as const;
  return [
    fixMarker(round, blocked),
    `**Factory fix, round ${round}**`,
    '',
    fix.summary.trim(),
    '',
    ...majors.map((f, i) => {
      const r = byNumber.get(i + 1);
      return `${i + 1}. ${r ? `${label[r.action]}: ${r.note}` : 'No answer from the fixer.'} (${f.problem.slice(0, 80)})`;
    }),
    '',
    blocked
      ? 'The fixer was blocked on at least one finding, so the factory stops fixing this PR: that is a problem with the factory, not the code. A person needs to look.'
      : checksOk
        ? 'Checks pass. A fresh review follows.'
        : 'Checks still fail, so the PR is back in draft. A person needs to look.',
  ].join('\n');
}

export interface ReviewDeps {
  github: GitHubIssues;
  workspace: Workspace;
  reviewer: Reviewer;
  fixer: Fixer;
  checks: (repoDir: string, signal: AbortSignal) => Promise<ChecksOutcome>;
  /** Fix rounds per PR before the factory hands it to a person. */
  maxFixRounds: number;
  runsDir: string;
  log: Logger;
  /** Told when each step starts and where the run is saved, for the dashboard. */
  onPhase?: (phase: Phase, round: number) => void;
  onRunDir?: (dir: string) => void;
}

/**
 * Posts the review as a formal GitHub review, not a comment:
 * - major findings: "Request changes", with a line comment on each one GitHub allows, and
 *   the factory:changes-requested label (the only signal on the factory's own PRs, where
 *   GitHub does not allow the author to request changes);
 * - none: a plain review, the factory's earlier change requests dismissed, the label removed;
 * - picnic's review:* gates on the PR and needs-human:* on the issue, as the reviewer picked.
 */
export async function publishReview(github: GitHubIssues, pr: PullRequest, issueNumber: number | null, review: Review, body: string, log: Logger): Promise<void> {
  const majors = review.findings.filter((f) => f.severity === 'major');
  const lineComments = majors
    .filter((f) => f.line !== null && f.file)
    .map((f) => ({ path: f.file, line: f.line!, body: `**Major:** ${f.problem}\n\n**Why:** ${f.why}\n\n**Fix:** ${f.fix}` }));
  const used = await github.submitReview({ pr: pr.number, event: majors.length > 0 ? 'REQUEST_CHANGES' : 'COMMENT', body, lineComments });
  if (majors.length > 0) {
    await github.addLabels(pr.number, [LABELS.changesRequested.name]);
  } else {
    const dismissed = await github.dismissOwnChangeRequests(pr.number, 'The factory re-reviewed this PR and found no major problems.');
    if (pr.labels.includes(LABELS.changesRequested.name)) await github.removeLabels(pr.number, [LABELS.changesRequested.name]);
    if (dismissed > 0) log(`PR #${pr.number}: dismissed ${dismissed} earlier change request(s)`);
  }
  const prLabels = review.labels.filter((l) => l.target === 'pr' && !pr.labels.includes(l.label)).map((l) => l.label);
  await github.addLabels(pr.number, prLabels);
  const issueLabels = review.labels.filter((l) => l.target === 'issue').map((l) => l.label);
  if (issueNumber !== null) await github.addLabels(issueNumber, issueLabels);
  log(`PR #${pr.number}: posted a ${used === 'REQUEST_CHANGES' ? '"request changes"' : 'comment'} review${prLabels.length + issueLabels.length ? `; labels ${[...prLabels, ...issueLabels.map((l) => `${l} on #${issueNumber}`)].join(', ')}` : ''}`);
}

/** Open, non-draft PRs whose head commit has not been reviewed yet, with their history. */
export async function prsToReview(github: GitHubIssues): Promise<{ pr: PullRequest; history: ReviewHistory }[]> {
  const out: { pr: PullRequest; history: ReviewHistory }[] = [];
  for (const pr of await github.listOpenPullRequests()) {
    if (pr.isDraft) continue;
    const history = readHistory(await github.getPrComments(pr.number));
    const feedback = await github.getPrFeedback(pr.number);
    // Review again on a new commit, on the factory:review label, or when a person has said
    // something since the factory's last review: people's feedback drives the loop too.
    const newFeedback = history.lastReviewAt !== null && feedback.some((f) => f.createdAt > history.lastReviewAt!);
    if (!history.reviewedShas.has(pr.headRefOid) || pr.labels.includes(LABELS.reviewAgain.name) || newFeedback) out.push({ pr, history });
  }
  return out;
}

const failedCheck = (c: ChecksOutcome) => {
  const f = c.results.find((r) => !r.ok);
  return f ? `\`${f.name}\` failed:\n${f.output}` : '';
};

/** One review round on one PR, and the fix that follows it if there is one. */
export async function reviewPr(pr: PullRequest, history: ReviewHistory, d: ReviewDeps, signal: AbortSignal): Promise<void> {
  const round = history.reviews + 1;
  const runDir = join(d.runsDir, `pr-${pr.number}-review-${round}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  mkdirSync(runDir, { recursive: true });
  d.onRunDir?.(runDir);
  const phase = d.onPhase ?? (() => {});
  const save = (name: string, data: unknown) => writeFileSync(join(runDir, name), JSON.stringify(data, null, 2) + '\n');

  // A person asking for another look also allows one more fix round past the cap.
  const requested = pr.labels.includes(LABELS.reviewAgain.name);
  if (requested) await d.github.clearReviewRequest(pr.number);
  const factoryPr = isFactoryPr(pr);
  await d.workspace.checkoutPr(pr, factoryPr);
  const issueNumber = parseClosedIssue(pr.body);
  let item: WorkItem | null = null;
  if (issueNumber !== null) {
    const issue = await d.github.getIssue(issueNumber).catch(() => null);
    if (issue) item = toWorkItem(issue, []);
  }

  d.log(`PR #${pr.number} review round ${round}`);
  phase('reviewer', round);
  const feedback = await d.github.getPrFeedback(pr.number);
  const review = await d.reviewer.review({ pr, item, history: history.comments, feedback }, d.workspace.dir, signal);
  save('review.json', review);
  const majors = review.findings.filter((f) => f.severity === 'major');
  const capReached = history.fixes >= d.maxFixRounds && !requested;
  const fixing = majors.length > 0 && factoryPr && !capReached && !history.blocked;
  await publishReview(d.github, pr, issueNumber, review, reviewComment({ review, sha: pr.headRefOid, round, fixing, capReached, factoryPr, blocked: history.blocked }), d.log);
  d.log(`PR #${pr.number}: ${majors.length} major, ${review.findings.length - majors.length} minor${fixing ? '; fixing' : ''}`);
  if (!fixing) return;

  // Fresh fixer; one retry in the same session if the checks fail.
  const fixRound = history.fixes + 1;
  phase('fixer', fixRound);
  let fix = await d.fixer.run({ prompt: buildFixerPrompt(pr.number, item, majors, feedback, pr.body), repoDir: d.workspace.dir, findings: majors.length, signal });
  phase('checks', fixRound);
  let checks = await d.checks(d.workspace.dir, signal);
  if (!checks.ok) {
    phase('fixer', fixRound);
    fix = await d.fixer.run({ prompt: buildFixerRetryPrompt(failedCheck(checks)), repoDir: d.workspace.dir, sessionId: fix.sessionId ?? undefined, findings: majors.length, signal });
    phase('checks', fixRound);
    checks = await d.checks(d.workspace.dir, signal);
  }
  phase('publishing', fixRound);
  save('fix.json', { fix: fix.report, checks });

  if (await d.workspace.commitAll(`Fix review round ${round} on #${pr.number}`)) await d.workspace.push(pr.headRefName);
  if (!checks.ok) await d.github.markPrDraft(pr.number);
  // The description is part of the fix: it becomes the commit message on main.
  if (fix.report.description.summary.trim()) {
    const body = renderPrDescription(fix.report.description, {
      specPath: item?.specPath ?? parseSpecPath(pr.body),
      issueNumber,
      draftNote: checks.ok ? undefined : '**The factory moved this PR back to draft:** checks still fail after the fix. A person needs to look.',
    });
    await d.github.setPrBody(pr.number, body);
  }
  await d.github.commentPr(pr.number, fixComment(fixRound, majors, fix.report, checks.ok));
}
