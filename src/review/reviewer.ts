import { NEEDS_HUMAN_LABELS, REVIEW_GATE_LABELS, type Feedback, type PullRequest } from '../../connectors/github/index.js';
import { runAgent, type WatchFactory } from '../build/agent.js';
import type { WorkItem } from '../issue.js';

/**
 * The reviewer reads a pull request's diff with a fresh context and reports findings,
 * each major or minor. Only major findings go to the fixer. It follows picnic's own
 * code-review skill (.agents/skills/code-review), which reviews on two axes:
 * Standards (picnic's documented rules) and Spec (the issue and OpenSpec change).
 */

export type Severity = 'major' | 'minor';

export interface Finding {
  severity: Severity;
  axis: 'standards' | 'spec';
  file: string;
  line: number | null;
  problem: string;
  /** The rule, requirement or risk it breaks. */
  why: string;
  fix: string;
}

/** A label from picnic's vocabulary the reviewer wants added, and why. */
export interface LabelPick {
  label: string;
  /** review:* gates go on the PR; needs-human:* go on the issue the PR closes. */
  target: 'pr' | 'issue';
  reason: string;
}

export interface Review {
  summary: string;
  findings: Finding[];
  labels: LabelPick[];
}

export const REVIEW_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'findings', 'labels'],
  properties: {
    summary: { type: 'string' },
    labels: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['label', 'reason'],
        properties: { label: { type: 'string', enum: [...REVIEW_GATE_LABELS, ...NEEDS_HUMAN_LABELS] }, reason: { type: 'string' } },
      },
    },
    findings: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'axis', 'file', 'line', 'problem', 'why', 'fix'],
        properties: {
          severity: { type: 'string', enum: ['major', 'minor'] },
          axis: { type: 'string', enum: ['standards', 'spec'] },
          file: { type: 'string' },
          line: { type: ['integer', 'null'] },
          problem: { type: 'string' },
          why: { type: 'string' },
          fix: { type: 'string' },
        },
      },
    },
  },
} as const;

export function checkReview(value: unknown): Review {
  if (!value || typeof value !== 'object') throw new Error('reviewer returned no report');
  const r = value as Record<string, unknown>;
  if (!Array.isArray(r['findings'])) throw new Error('reviewer report has no findings array');
  const findings = (r['findings'] as Record<string, unknown>[]).map((f, i) => {
    if (f['severity'] !== 'major' && f['severity'] !== 'minor') throw new Error(`findings[${i}].severity must be major or minor`);
    return {
      severity: f['severity'],
      axis: f['axis'] === 'spec' ? 'spec' : 'standards',
      file: String(f['file'] ?? ''),
      line: typeof f['line'] === 'number' ? f['line'] : null,
      problem: String(f['problem'] ?? ''),
      why: String(f['why'] ?? ''),
      fix: String(f['fix'] ?? ''),
    } satisfies Finding;
  });
  // Only picnic's own vocabulary; anything else is dropped. merge:hold is a maintainer's call.
  const allowed = new Set<string>([...REVIEW_GATE_LABELS, ...NEEDS_HUMAN_LABELS]);
  const labels: LabelPick[] = (Array.isArray(r['labels']) ? (r['labels'] as Record<string, unknown>[]) : [])
    .map((l) => ({ label: String(l['label'] ?? ''), reason: String(l['reason'] ?? '') }))
    .filter((l) => allowed.has(l.label))
    .map((l) => ({ ...l, target: l.label.startsWith('needs-human:') ? ('issue' as const) : ('pr' as const) }));
  return { summary: String(r['summary'] ?? ''), findings, labels };
}

/** The bar for "major". Everything else is minor and is only reported. */
export const MAJOR_MEANS = [
  'A requirement, scenario or acceptance criterion of the issue or its OpenSpec change is missing or wrong.',
  'A bug: wrong behaviour, a crash, lost or damaged saved data, a race, an error the person never sees.',
  'A broken rule from CODING_STANDARDS.md or ARCHITECTURE.md that matters: the package boundaries, validating saved data at the boundary, strict TypeScript (`any`, `enum`), mocking Picnic\'s own modules, a required test missing, or behaviour built that the change does not ask for.',
  'A security or privacy problem.',
];
export const MINOR_MEANS = 'Naming, wording, comments, style, small simplifications, and anything that is a matter of taste. When in doubt, it is minor.';

export interface ReviewInput {
  pr: PullRequest;
  /** The issue the PR closes, if it names one. */
  item: WorkItem | null;
  /** The factory's earlier review and fix comments on this PR, oldest first. */
  history: string[];
  /** What people said on the PR: reviews, line comments, comments. */
  feedback: Feedback[];
}

/** People's feedback as plain text for a prompt. */
export function formatFeedback(feedback: Feedback[]): string {
  return feedback
    .map((f) => {
      const where = f.kind === 'line' ? ` on ${f.path}${f.line ? `:${f.line}` : ''}` : '';
      const what = f.kind === 'review' ? `review (${f.state})` : f.kind === 'line' ? 'line comment' : 'comment';
      return `--- ${f.author}, ${what}${where}, ${f.createdAt}\n${f.body.trim()}`;
    })
    .join('\n\n');
}

export function buildReviewerPrompt(i: ReviewInput, retryReason?: string): string {
  const base = `origin/${i.pr.baseRefName}`;
  const lines = [
    `You are reviewing pull request #${i.pr.number} on Picnic, "${i.pr.title}", by ${i.pr.author}. The PR's head is checked out in this directory. You can read files and run read-only git commands. You cannot change anything.`,
    '',
    `Review the changes with \`git diff ${base}...HEAD\` and \`git log ${base}..HEAD\`.`,
    '',
    'Follow the review in .agents/skills/code-review/SKILL.md: the Standards axis (every document on how code is written here, CODING_STANDARDS.md and ARCHITECTURE.md first, plus its smell baseline) and the Spec axis. Do both axes yourself, one after the other. Skip its steps about asking the user and starting sub-agents: the fixed point and the spec are given here.',
    '',
  ];
  lines.push('The PR description (the PR title and body become the commit message on main):', '', i.pr.body.trim() || '(empty)', '');
  if (i.item) {
    lines.push(
      `Spec axis: the PR delivers issue #${i.item.number}, "${i.item.title}", and the OpenSpec change ${i.item.specPath ?? 'that the issue links to'}. The issue:`,
      '',
      i.item.body.trim(),
      '',
    );
  } else {
    lines.push('Spec axis: the PR names no issue. Judge it against its description above and any OpenSpec change it touches.', '');
  }
  if (i.feedback.length > 0) {
    lines.push(
      '## What teammates said on this PR',
      '',
      'Read all of it. Each request from a teammate that the code at HEAD does not yet meet is a MAJOR finding (axis "spec"), even if you would not have asked for it yourself. Name the teammate in `why`. If a request conflicts with the docs or the spec, still report it as major and say so in `why`; a person decides.',
      '',
      formatFeedback(i.feedback),
      '',
    );
  }
  if (i.history.length > 0) {
    lines.push(
      '## Earlier review rounds on this PR',
      '',
      'A fixer has worked on the major findings below. Check each is really fixed. If the fixer disputed one with a sound reason, drop it. Do not raise new points about code the fixer did not touch unless they are major.',
      '',
      ...i.history,
      '',
    );
  }
  lines.push(
    '## Severity',
    '',
    'Mark a finding major only if it is one of these:',
    ...MAJOR_MEANS.map((m) => `- ${m}`),
    `Minor: ${MINOR_MEANS}`,
    'Major findings are fixed automatically and then reviewed again, so a wrong "major" costs a whole round. Be sure.',
    '',
    'For each finding give the file, the line (or null), the problem, why it matters (name the rule or the requirement), and the fix. `summary` is one or two sentences on the PR overall. No findings is a fine answer.',
    '',
    '## Labels',
    '',
    "Pick labels from picnic's docs/agents/issue-tracker.md, only when they apply to this PR, each with a one-line reason:",
    '- `review:dependency`: the PR adds a new direct dependency or workspace package.',
    '- `review:schema`: the PR changes a saved-data format, database schema or public API contract.',
    '- `review:data-store`: the PR adds or replaces a data store.',
    '- `needs-human:*` (design, peer-review, product, legal, privacy, security, rollback): a specific action only a person can take before this can merge, for example a Cloudflare check or a teammate review the issue asks for. These go on the issue.',
    'Never pick `merge:hold`: that is a maintainer’s call. No labels is a fine answer.',
    '',
    'Write in simple, plain English that a busy teammate understands on first read: short sentences, everyday words, no jargon. Each of problem, why and fix is one or two sentences.',
    'Check that earlier findings are really fixed in the code at HEAD, not just reported as fixed.',
  );
  if (retryReason) lines.push('', `Your previous answer was rejected: ${retryReason}. Answer again.`);
  return lines.join('\n') + '\n';
}

export interface ReviewerOptions {
  /** Watches each run, for the dashboard. */
  watch?: WatchFactory;
  env: Record<string, string>;
  timeoutMs: number;
  model?: string;
  bin?: string;
}

export function reviewerArgs(o: Pick<ReviewerOptions, 'model'>): string[] {
  const readOnlyGit = ['Bash(git diff *)', 'Bash(git log *)', 'Bash(git show *)', 'Bash(git status *)'];
  const args = [
    '--tools',
    'Bash,Read,Glob,Grep',
    '--allowedTools',
    ['Read', 'Glob', 'Grep', ...readOnlyGit].join(','),
    '--strict-mcp-config',
    '--json-schema',
    JSON.stringify(REVIEW_SCHEMA),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

export interface Reviewer {
  review(input: ReviewInput, repoDir: string, signal: AbortSignal): Promise<Review>;
}

/** A fresh session every time: it never sees the coder's or fixer's own account of the work. */
export function createReviewer(o: ReviewerOptions): Reviewer {
  return {
    async review(input, repoDir, signal) {
      let reason: string | undefined;
      for (let attempt = 0; attempt < 2; attempt++) {
        const r = await runAgent({ cwd: repoDir, prompt: buildReviewerPrompt(input, reason), args: reviewerArgs(o), env: o.env, timeoutMs: o.timeoutMs, signal, bin: o.bin, watch: o.watch?.() });
        try {
          return checkReview(r.structured);
        } catch (err) {
          reason = err instanceof Error ? err.message : String(err);
        }
      }
      throw new Error(`reviewer returned an invalid report twice: ${reason}`);
    },
  };
}
