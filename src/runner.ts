import { join } from 'node:path';
import type { GitHubIssues, Issue } from '../connectors/github/index.js';
import { runIssueLoop, type LoopDeps, type Logger } from './build/loop.js';
import { parseClosedIssue, toWorkItem } from './issue.js';
import { prsToReview, reviewPr, type ReviewDeps } from './review/loop.js';
import { doneComment, prBody, prTitle, questionsComment } from './report.js';
import type { FactoryStatus } from './status.js';
import { branchFor, type Workspace } from './workspace.js';

export interface RunnerDeps {
  github: GitHubIssues;
  workspace: Workspace;
  loop: Omit<LoopDeps, 'runDir'>;
  review: Pick<ReviewDeps, 'reviewer' | 'fixer' | 'checks' | 'maxFixRounds'>;
  /** Run logs go to `<runsDir>/issue-<n>-<time>/` and `<runsDir>/pr-<n>-review-<r>-<time>/`. */
  runsDir: string;
  log: Logger;
  status: FactoryStatus;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));
const stamp = () => new Date().toISOString().replace(/[:.]/g, '-');

/**
 * One job at a time. Each tick:
 *  1. hand answered questions back to the issue queue;
 *  2. review one open PR with an unreviewed head commit (and fix it, if it is the
 *     factory's and has major findings), because finishing work beats starting more;
 *  3. otherwise take the lowest-numbered ready issue with no open blockers.
 * An issue that pauses for feedback leaves the queue, so the next tick moves on.
 * When the factory is off, it still looks at the queue (for the dashboard) but starts nothing.
 * ONLY_ISSUES narrows both the issues it takes and the PRs it reviews.
 */
export function createRunner(d: RunnerDeps) {
  const { status } = d;
  const allowed = (n: number | null) => {
    const only = status.onlyIssues();
    return only === null || (n !== null && only.includes(n));
  };

  async function work(issue: Issue, signal: AbortSignal): Promise<void> {
    const { github: gh, workspace: ws, log } = d;
    const branch = branchFor(issue.number);
    status.startJob({ kind: 'issue', number: issue.number, title: issue.title, url: issue.url });
    await gh.claim(issue.number);
    log(`#${issue.number} claimed: ${issue.title}`);
    try {
      const item = toWorkItem(issue, await gh.getComments(issue.number));
      await ws.prepare(branch);
      const runDir = join(d.runsDir, `issue-${issue.number}-${stamp()}`);
      status.setRunDir(runDir);
      const outcome = await runIssueLoop(item, ws.dir, { ...d.loop, runDir, onPhase: (p, r) => status.phase(p, r) }, signal);

      status.phase('publishing', outcome.rounds);
      await ws.commitAll(`Work on #${issue.number}: ${outcome.status}, round ${outcome.rounds}`);
      let prUrl: string | null = null;
      if (await ws.hasWork()) {
        await ws.push(branch);
        prUrl = await gh.upsertPullRequest({ branch, title: prTitle(item), body: prBody(item, outcome), draft: outcome.status !== 'passed' });
      }

      if (outcome.status === 'needs_feedback') {
        await gh.askForFeedback(issue.number, questionsComment(outcome.coder.questions, prUrl));
        log(`#${issue.number} waiting for feedback (${outcome.coder.questions.length} question(s))`);
        status.endJob(`asked ${outcome.coder.questions.length} question(s)`, prUrl);
        return;
      }
      await gh.release(issue.number);
      await gh.comment(issue.number, prUrl ? doneComment(outcome, prUrl) : 'I finished without changing anything. Nothing to review.');
      log(`#${issue.number} ${outcome.status} after ${outcome.rounds} round(s)${prUrl ? `: ${prUrl}` : ''}`);
      status.endJob(outcome.status === 'passed' ? `PR ready after ${outcome.rounds} round(s)` : `draft PR, ${outcome.failures.length} problem(s) left`, prUrl);
    } catch (err) {
      // Crashes and box problems: say so and step back. A human re-adds ready-for-agent.
      log(`#${issue.number} crashed: ${errorText(err)}`);
      status.endJob(`error: ${errorText(err).slice(0, 120)}`);
      await gh.release(issue.number).catch(() => {});
      await gh.comment(issue.number, `The factory stopped on this issue because of an error, not a product question:\n\n\`\`\`\n${errorText(err).slice(0, 1500)}\n\`\`\`\n\nAdd \`ready-for-agent\` again to retry.`).catch(() => {});
    }
  }

  /** Commits whose review crashed since this factory started; retried after a restart, not before. */
  const failedReviews = new Set<string>();

  async function review(pending: Awaited<ReturnType<typeof prsToReview>>[number], signal: AbortSignal): Promise<void> {
    const { pr } = pending;
    status.startJob({ kind: 'pr', number: pr.number, title: pr.title, url: pr.url });
    try {
      await reviewPr(
        pr,
        pending.history,
        { ...d.review, github: d.github, workspace: d.workspace, runsDir: d.runsDir, log: d.log, onPhase: (p, r) => status.phase(p, r), onRunDir: (dir) => status.setRunDir(dir) },
        signal,
      );
      status.endJob('reviewed', pr.url);
    } catch (err) {
      d.log(`PR #${pr.number} review crashed: ${errorText(err)}`);
      failedReviews.add(pr.headRefOid);
      status.endJob(`error: ${errorText(err).slice(0, 120)}`, pr.url);
      // Say so on the PR. The marker records the error; the commit is retried after a restart.
      await d.github
        .commentPr(pr.number, `<!-- factory-review sha=${pr.headRefOid} round=0 -->\nThe factory could not review this commit because of an error:\n\n\`\`\`\n${errorText(err).slice(0, 1500)}\n\`\`\``)
        .catch(() => {});
    }
  }

  return {
    /** One pass. `force` runs even when the factory is off (`npm run once`). Returns what it worked on, or null. */
    async tick(signal: AbortSignal, force = false): Promise<string | null> {
      const answered = await d.github.collectFeedback();
      for (const a of answered) d.log(`#${a.issue.number} answered; back in the queue`);

      const prs = (await prsToReview(d.github)).filter((p) => allowed(parseClosedIssue(p.pr.body)) && !failedReviews.has(p.pr.headRefOid));
      const ready = (await d.github.listReady()).filter((i) => allowed(i.number));
      const waiting = (await d.github.listWaiting()).filter((i) => allowed(i.number));
      const item = (x: { number: number; title: string; url: string }) => ({ number: x.number, title: x.title, url: x.url });
      status.setQueue({ ready: ready.map(item), waiting: waiting.map(item), prsToReview: prs.map((p) => item(p.pr)) });

      if (!force && !status.isOn()) return null;
      const [pending] = prs;
      if (pending) {
        await review(pending, signal);
        return `PR #${pending.pr.number}`;
      }
      const [next] = ready;
      if (!next) return null;
      await work(next, signal);
      return `#${next.number}`;
    },
  };
}
