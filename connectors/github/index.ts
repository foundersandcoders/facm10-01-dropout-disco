// GitHub issues connector: the factory's inbox and outbox.
//
// Lifecycle of an issue on the product repo:
//   ready-for-agent         -> a human says "build this"; the factory may pick it up
//                              once every issue blocking it is closed
//   + blocked               -> ready, but an issue blocking it is still open; the factory
//                              adds it and takes it off again once the blockers close
//   factory:in-progress     -> the factory claimed it (stops a second pickup)
//   factory:needs-feedback  -> the factory asked a question in a comment and is waiting
//   (a human replies)       -> back to ready-for-agent
//
// `ready-for-agent` is picnic's existing label (see docs/agents/issue-tracker.md there);
// the factory reuses it rather than inventing its own, and never restyles it.
// Requirements live in the OpenSpec change linked at the top of each issue body.
//
// Talks to GitHub through the `gh` CLI, so it uses whatever account `gh` is logged in as.

import { execFile } from 'node:child_process';

export const LABELS = {
  ready: { name: 'ready-for-agent', color: '0e8a16', description: 'Ready for an agent to build' },
  inProgress: { name: 'factory:in-progress', color: 'fbca04', description: 'The factory is working on this' },
  needsFeedback: { name: 'factory:needs-feedback', color: 'd93f0b', description: 'The factory asked a question; reply in a comment' },
  reviewAgain: { name: 'factory:review', color: '1d76db', description: 'Ask the factory to review this PR again' },
  changesRequested: { name: 'factory:changes-requested', color: 'b60205', description: 'The factory review found major problems that are not fixed yet' },
  blocked: { name: 'blocked', color: 'b4a7d6', description: 'Waits for an issue that blocks it to close' },
} as const;

/** Labels the reviewer may add, from picnic's docs/agents/issue-tracker.md. merge:hold stays a maintainer's call. */
export const REVIEW_GATE_LABELS = ['review:dependency', 'review:schema', 'review:data-store'] as const;
export const NEEDS_HUMAN_LABELS = [
  'needs-human:design',
  'needs-human:peer-review',
  'needs-human:product',
  'needs-human:legal',
  'needs-human:privacy',
  'needs-human:security',
  'needs-human:rollback',
] as const;

/** A comment on one line of the diff, part of a review. */
export interface LineComment {
  path: string;
  line: number;
  body: string;
}

export interface Issue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: string[];
}

export interface Comment {
  author: string;
  body: string;
  createdAt: string;
}

/** Runs `gh` with args (and optional stdin) and returns stdout. Swappable for tests. */
export type GhRunner = (args: string[], stdin?: string) => Promise<string>;

export const runGh: GhRunner = (args, stdin) =>
  new Promise((resolve, reject) => {
    const child = execFile('gh', args, { maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => (err ? reject(new Error(`${err.message}\n${stderr}`)) : resolve(stdout)));
    if (stdin !== undefined) child.stdin?.end(stdin);
    else child.stdin?.end();
  });

/** One thing a person said on a PR. */
export interface Feedback {
  kind: 'review' | 'line' | 'comment';
  author: string;
  createdAt: string;
  body: string;
  /** Review state (APPROVED, CHANGES_REQUESTED, COMMENTED) for reviews; file and line for line comments. */
  state?: string;
  path?: string;
  line?: number | null;
}

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  url: string;
  author: string;
  headRefName: string;
  /** Commit at the head of the PR. A new one means a new review. */
  headRefOid: string;
  baseRefName: string;
  isDraft: boolean;
  labels: string[];
}

export interface GitHubIssues {
  ensureLabels(): Promise<void>;
  createIssue(input: { title: string; body: string; labels?: string[] }): Promise<Issue>;
  /** Open `ready-for-agent` issues with no open blockers, lowest number first. */
  listReady(): Promise<Issue[]>;
  /** Open issues waiting for answers (factory:needs-feedback). */
  listWaiting(): Promise<Issue[]>;
  claim(issue: number): Promise<void>;
  askForFeedback(issue: number, question: string): Promise<void>;
  /** Issues waiting on feedback where a human has commented since the factory's last comment. Moves them back to ready. */
  collectFeedback(): Promise<{ issue: Issue; replies: Comment[] }[]>;
  comment(issue: number, body: string): Promise<void>;
  getComments(issue: number): Promise<Comment[]>;
  getIssue(issue: number): Promise<Issue>;
  /** Removes the factory's working labels, so the issue waits for a human to re-label it. */
  release(issue: number): Promise<void>;
  /** Opens a pull request for `branch`, or updates the one already open. `draft` is kept in sync both ways. */
  upsertPullRequest(input: { branch: string; title: string; body: string; draft: boolean }): Promise<string>;
  /** Open pull requests, lowest number first. */
  listOpenPullRequests(): Promise<PullRequest[]>;
  getPrComments(pr: number): Promise<Comment[]>;
  /** What people (not the factory) said on a PR: reviews, line comments and comments, oldest first. */
  getPrFeedback(pr: number): Promise<Feedback[]>;
  commentPr(pr: number, body: string): Promise<void>;
  markPrDraft(pr: number): Promise<void>;
  setPrBody(pr: number, body: string): Promise<void>;
  /**
   * Posts a formal review. REQUEST_CHANGES is not allowed on the factory's own PRs (GitHub
   * forbids it for the author), so there it becomes COMMENT. Line comments that GitHub
   * refuses (a line outside the diff) are dropped and folded into the body.
   * Returns the event actually used.
   */
  submitReview(input: { pr: number; event: 'REQUEST_CHANGES' | 'COMMENT'; body: string; lineComments?: LineComment[] }): Promise<'REQUEST_CHANGES' | 'COMMENT'>;
  /** Dismisses the factory's own earlier "changes requested" reviews on a PR. */
  dismissOwnChangeRequests(pr: number, message: string): Promise<number>;
  addLabels(target: number, labels: string[]): Promise<void>;
  removeLabels(target: number, labels: string[]): Promise<void>;
  /** The login gh is using (the factory's account). */
  whoami(): Promise<string>;
  /** Takes the factory:review label off, once the requested review has started. */
  clearReviewRequest(pr: number): Promise<void>;
}

/** Marker the factory puts in its own comments, so it can tell them from human ones even when posting as a shared account. */
export const FACTORY_MARKER = '<!-- factory -->';

const ISSUE_FIELDS = 'number,title,body,url,labels';

interface RawIssue {
  number: number;
  title: string;
  body: string;
  url: string;
  labels: { name: string }[];
}

const toIssue = (r: RawIssue): Issue => ({
  number: r.number,
  title: r.title,
  body: r.body ?? '',
  url: r.url,
  labels: r.labels.map((l) => l.name),
});

export function createGitHubIssues(opts: { repo: string; gh?: GhRunner }): GitHubIssues {
  const gh = opts.gh ?? runGh;
  const repo = opts.repo;

  let me: string | null = null;
  const whoami = async () => (me ??= (await gh(['api', 'user', '--jq', '.login'])).trim());

  const listByLabel = async (label: string): Promise<Issue[]> => {
    const out = await gh(['issue', 'list', '-R', repo, '--label', label, '--state', 'open', '--limit', '100', '--json', ISSUE_FIELDS]);
    return (JSON.parse(out) as RawIssue[]).map(toIssue).sort((a, b) => a.number - b.number);
  };

  const relabel = (issue: number, add: string, remove: string[]) =>
    gh(['issue', 'edit', String(issue), '-R', repo, '--add-label', add, ...remove.flatMap((r) => ['--remove-label', r])]);

  const comment = async (issue: number, body: string) => {
    await gh(['issue', 'comment', String(issue), '-R', repo, '--body', `${FACTORY_MARKER}\n${body}`]);
  };

  const getComments = async (issue: number): Promise<Comment[]> => {
    const out = await gh(['issue', 'view', String(issue), '-R', repo, '--json', 'comments']);
    const raw = JSON.parse(out) as { comments: { author: { login: string } | null; body: string; createdAt: string }[] };
    return raw.comments.map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body, createdAt: c.createdAt }));
  };

  return {
    async ensureLabels() {
      // Only the factory's own labels; ready-for-agent belongs to picnic and is left alone.
      for (const l of [LABELS.inProgress, LABELS.needsFeedback, LABELS.reviewAgain, LABELS.changesRequested, LABELS.blocked]) {
        await gh(['label', 'create', l.name, '-R', repo, '--color', l.color, '--description', l.description, '--force']);
      }
    },

    async createIssue({ title, body, labels = [] }) {
      const url = (await gh(['issue', 'create', '-R', repo, '--title', title, '--body', body, ...labels.flatMap((l) => ['--label', l])])).trim();
      const number = Number(url.split('/').pop());
      return { number, title, body, url, labels };
    },

    async listReady() {
      const ready: Issue[] = [];
      for (const issue of await listByLabel(LABELS.ready.name)) {
        const open = await gh(['api', `repos/${repo}/issues/${issue.number}`, '--jq', '.issue_dependencies_summary.blocked_by // 0']);
        const blocked = Number(open.trim()) > 0;
        // Keep the `blocked` label in step with the blockers, so people can see why an issue waits.
        const labelled = issue.labels.includes(LABELS.blocked.name);
        if (blocked && !labelled) await gh(['issue', 'edit', String(issue.number), '-R', repo, '--add-label', LABELS.blocked.name]);
        if (!blocked && labelled) await gh(['issue', 'edit', String(issue.number), '-R', repo, '--remove-label', LABELS.blocked.name]);
        if (!blocked) ready.push(issue);
      }
      return ready;
    },

    listWaiting: () => listByLabel(LABELS.needsFeedback.name),

    async claim(issue) {
      // Picnic's docs/agents/issue-tracker.md claims a ticket by assigning it.
      await gh(['issue', 'edit', String(issue), '-R', repo, '--add-label', LABELS.inProgress.name, '--remove-label', LABELS.ready.name, '--add-assignee', '@me']);
    },

    async askForFeedback(issue, question) {
      await comment(issue, question);
      await relabel(issue, LABELS.needsFeedback.name, [LABELS.inProgress.name, LABELS.ready.name]);
    },

    async collectFeedback() {
      const waiting = await listByLabel(LABELS.needsFeedback.name);
      const answered: { issue: Issue; replies: Comment[] }[] = [];
      for (const issue of waiting) {
        const comments = await getComments(issue.number);
        let lastOurs = -1;
        comments.forEach((c, i) => { if (c.body.startsWith(FACTORY_MARKER)) lastOurs = i; });
        const replies = comments.slice(lastOurs + 1);
        if (replies.length === 0) continue;
        await relabel(issue.number, LABELS.ready.name, [LABELS.needsFeedback.name]);
        answered.push({ issue, replies });
      }
      return answered;
    },

    comment,
    getComments,

    async getIssue(issue) {
      return toIssue(JSON.parse(await gh(['issue', 'view', String(issue), '-R', repo, '--json', ISSUE_FIELDS])) as RawIssue);
    },

    async release(issue) {
      await gh(['issue', 'edit', String(issue), '-R', repo, '--remove-label', LABELS.inProgress.name, '--remove-label', LABELS.needsFeedback.name, '--remove-assignee', '@me']);
    },

    async upsertPullRequest({ branch, title, body, draft }) {
      const open = JSON.parse(await gh(['pr', 'list', '-R', repo, '--head', branch, '--state', 'open', '--json', 'number,url,isDraft'])) as {
        number: number;
        url: string;
        isDraft: boolean;
      }[];
      const pr = open[0];
      if (!pr) {
        const out = await gh(['pr', 'create', '-R', repo, '--base', 'main', '--head', branch, '--title', title, '--body', body, ...(draft ? ['--draft'] : [])]);
        return out.trim().split('\n').pop()!.trim();
      }
      await gh(['pr', 'edit', String(pr.number), '-R', repo, '--title', title, '--body', body]);
      if (pr.isDraft && !draft) await gh(['pr', 'ready', String(pr.number), '-R', repo]);
      if (!pr.isDraft && draft) await gh(['pr', 'ready', String(pr.number), '-R', repo, '--undo']);
      return pr.url;
    },

    async listOpenPullRequests() {
      const out = await gh(['pr', 'list', '-R', repo, '--state', 'open', '--limit', '100', '--json', 'number,title,body,url,author,headRefName,headRefOid,baseRefName,isDraft,labels']);
      const raw = JSON.parse(out) as (Omit<PullRequest, 'author' | 'labels'> & { author: { login: string } | null; labels?: { name: string }[] })[];
      return raw
        .map((p) => ({ ...p, body: p.body ?? '', author: p.author?.login ?? 'ghost', labels: (p.labels ?? []).map((l) => l.name) }))
        .sort((a, b) => a.number - b.number);
    },

    async getPrComments(pr) {
      // The factory's reviews carry its markers too, so its history is comments plus reviews.
      const out = await gh(['pr', 'view', String(pr), '-R', repo, '--json', 'comments,reviews']);
      const raw = JSON.parse(out) as {
        comments: { author: { login: string } | null; body: string; createdAt: string }[];
        reviews?: { author: { login: string } | null; body: string; submittedAt: string }[];
      };
      return [
        ...raw.comments.map((c) => ({ author: c.author?.login ?? 'ghost', body: c.body, createdAt: c.createdAt })),
        ...(raw.reviews ?? []).map((r) => ({ author: r.author?.login ?? 'ghost', body: r.body, createdAt: r.submittedAt })),
      ].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async submitReview({ pr, event, body, lineComments = [] }) {
      const me = await whoami();
      const view = JSON.parse(await gh(['pr', 'view', String(pr), '-R', repo, '--json', 'author,headRefOid'])) as { author: { login: string } | null; headRefOid: string };
      const used = event === 'REQUEST_CHANGES' && view.author?.login === me ? 'COMMENT' : event;
      const post = async (comments: LineComment[], text: string) => {
        const payload = JSON.stringify({ commit_id: view.headRefOid, event: used, body: `${FACTORY_MARKER}\n${text}`, comments: comments.map((c) => ({ path: c.path, line: c.line, side: 'RIGHT', body: c.body })) });
        await gh(['api', '-X', 'POST', `repos/${repo}/pulls/${pr}/reviews`, '--input', '-', '--silent'], payload);
      };
      try {
        await post(lineComments, body);
      } catch {
        // Usually a line outside the diff. The findings are all in the body anyway.
        await post([], body);
      }
      return used;
    },

    async dismissOwnChangeRequests(pr, message) {
      const me = await whoami();
      const reviews = JSON.parse(await gh(['api', `repos/${repo}/pulls/${pr}/reviews`, '--paginate'])) as { id: number; state: string; user: { login: string } | null }[];
      let n = 0;
      for (const r of reviews) {
        if (r.state !== 'CHANGES_REQUESTED' || r.user?.login !== me) continue;
        await gh(['api', '-X', 'PUT', `repos/${repo}/pulls/${pr}/reviews/${r.id}/dismissals`, '-f', `message=${message}`, '-f', 'event=DISMISS', '--silent']);
        n++;
      }
      return n;
    },

    async addLabels(target, labels) {
      if (labels.length === 0) return;
      await gh(['issue', 'edit', String(target), '-R', repo, ...labels.flatMap((l) => ['--add-label', l])]);
    },

    async removeLabels(target, labels) {
      if (labels.length === 0) return;
      await gh(['issue', 'edit', String(target), '-R', repo, ...labels.flatMap((l) => ['--remove-label', l])]);
    },

    whoami,

    async getPrFeedback(pr) {
      const view = JSON.parse(await gh(['pr', 'view', String(pr), '-R', repo, '--json', 'reviews'])) as {
        reviews: { author: { login: string } | null; body: string; state: string; submittedAt: string }[];
      };
      // Comments come from the REST API, which says whether the author is a bot. Bots (like
      // Cloudflare's deploy-status comment, re-posted on every push) are not people's feedback:
      // counting them re-reviewed the same commit after every push.
      type RestComment = { user: { login: string; type?: string } | null; body: string; created_at: string };
      const human = (c: RestComment) => c.user?.type !== 'Bot' && !c.body.startsWith(FACTORY_MARKER);
      const comments = JSON.parse(await gh(['api', `repos/${repo}/issues/${pr}/comments`, '--paginate'])) as RestComment[];
      const lines = JSON.parse(await gh(['api', `repos/${repo}/pulls/${pr}/comments`, '--paginate'])) as (RestComment & { path: string; line: number | null })[];
      const out: Feedback[] = [
        ...comments.filter(human).map((c) => ({ kind: 'comment' as const, author: c.user?.login ?? 'ghost', createdAt: c.created_at, body: c.body })),
        ...view.reviews.filter((r) => !r.body.startsWith(FACTORY_MARKER) && (r.body.trim() || r.state !== 'COMMENTED')).map((r) => ({ kind: 'review' as const, author: r.author?.login ?? 'ghost', createdAt: r.submittedAt, body: r.body, state: r.state })),
        ...lines.filter(human).map((l) => ({ kind: 'line' as const, author: l.user?.login ?? 'ghost', createdAt: l.created_at, body: l.body, path: l.path, line: l.line })),
      ];
      return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    },

    async commentPr(pr, body) {
      await gh(['pr', 'comment', String(pr), '-R', repo, '--body', `${FACTORY_MARKER}\n${body}`]);
    },

    async clearReviewRequest(pr) {
      await gh(['pr', 'edit', String(pr), '-R', repo, '--remove-label', LABELS.reviewAgain.name]);
    },

    async setPrBody(pr, body) {
      await gh(['pr', 'edit', String(pr), '-R', repo, '--body', body]);
    },

    async markPrDraft(pr) {
      await gh(['pr', 'ready', String(pr), '-R', repo, '--undo']);
    },
  };
}
