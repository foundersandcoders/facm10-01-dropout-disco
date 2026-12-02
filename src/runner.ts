import { join } from 'node:path';
import type { GitHubIssues, Issue } from '../connectors/github/index.js';
import { runIssueLoop, type LoopDeps, type Logger } from './build/loop.js';
import { toWorkItem } from './issue.js';
import { prsToReview, reviewPr, type ReviewDeps } from './review/loop.js';
import { doneComment, prBody, prTitle, questionsComment } from './report.js';
import { branchFor, type Workspace } from './workspace.js';

export interface RunnerDeps {
  github: GitHubIssues;
  workspace: Workspace;
  loop: Omit<LoopDeps, 'runDir'>;
  review: Pick<ReviewDeps, 'reviewer' | 'fixer' | 'checks' | 'maxFixRounds'>;
  /** Run logs go to `<runsDir>/issue-<n>-<time>/`. */
  runsDir: string;
  log: Logger;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * One job at a time. Each tick:
 *  1. hand answered questions back to the issue queue;
 *  2. review one open PR with an unreviewed head commit (and fix it, if it is the
 *     factory's and has major findings), because finishing work beats starting more;
 *  3. otherwise take the lowest-numbered ready issue with no open blockers.
 * An issue that pauses for feedback leaves the queue, so the next tick moves on.
 */
export function createRunner(d: RunnerDeps) {
  async function work(issue: Issue, signal: AbortSignal): Promise<void> {
    const { github: gh, workspace: ws, log } = d;
    const branch = branchFor(issue.number);
    await gh.claim(issue.number);
    log(`#${issue.number} claimed: ${issue.title}`);
    try {
      const item = toWorkItem(issue, await gh.getComments(issue.number));
      await ws.prepare(branch);
      const runDir = join(d.runsDir, `issue-${issue.number}-${new Date().toISOString().replace(/[:.]/g, '-')}`);
      const outcome = await runIssueLoop(item, ws.dir, { ...d.loop, runDir }, signal);

      await ws.commitAll(`Work on #${issue.number}: ${outcome.status}, round ${outcome.rounds}`);
      let prUrl: string | null = null;
      if (await ws.hasWork()) {
        await ws.push(branch);
        prUrl = await gh.upsertPullRequest({ branch, title: prTitle(item), body: prBody(item, outcome), draft: outcome.status !== 'passed' });
      }

      if (outcome.status === 'needs_feedback') {
        await gh.askForFeedback(issue.number, questionsComment(outcome.coder.questions, prUrl));
        log(`#${issue.number} waiting for feedback (${outcome.coder.questions.length} question(s))`);
        return;
      }
      await gh.release(issue.number);
      await gh.comment(issue.number, prUrl ? doneComment(outcome, prUrl) : 'I finished without changing anything. Nothing to review.');
      log(`#${issue.number} ${outcome.status} after ${outcome.rounds} round(s)${prUrl ? `: ${prUrl}` : ''}`);
    } catch (err) {
      // Crashes and box problems: say so and step back. A human re-adds ready-for-agent.
      log(`#${issue.number} crashed: ${errorText(err)}`);
      await gh.release(issue.number).catch(() => {});
      await gh.comment(issue.number, `The factory stopped on this issue because of an error, not a product question:\n\n\`\`\`\n${errorText(err).slice(0, 1500)}\n\`\`\`\n\nAdd \`ready-for-agent\` again to retry.`).catch(() => {});
    }
  }

  return {
    /** One pass. Returns what it worked on, or null if there was nothing to do. */
    async tick(signal: AbortSignal): Promise<string | null> {
      const answered = await d.github.collectFeedback();
      for (const a of answered) d.log(`#${a.issue.number} answered; back in the queue`);

      const [pending] = await prsToReview(d.github);
      if (pending) {
        try {
          await reviewPr(pending.pr, pending.history, { ...d.review, github: d.github, workspace: d.workspace, runsDir: d.runsDir, log: d.log }, signal);
        } catch (err) {
          d.log(`PR #${pending.pr.number} review crashed: ${errorText(err)}`);
          // Mark the commit as seen so a broken PR does not block the queue; a new push retries.
          await d.github.commentPr(pending.pr.number, `<!-- factory-review sha=${pending.pr.headRefOid} round=0 -->\nThe factory could not review this commit because of an error:\n\n\`\`\`\n${errorText(err).slice(0, 1500)}\n\`\`\``).catch(() => {});
        }
        return `PR #${pending.pr.number}`;
      }

      const [next] = await d.github.listReady();
      if (!next) return null;
      await work(next, signal);
      return `#${next.number}`;
    },
  };
}
