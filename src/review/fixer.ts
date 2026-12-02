import type { SandboxMode } from '../config.js';
import { runAgent, type WatchFactory } from '../build/agent.js';
import { writerArgs } from '../build/coder.js';
import type { WorkItem } from '../issue.js';
import { formatFeedback, type Finding } from './reviewer.js';
import type { PrDescription } from '../report.js';
import type { Feedback } from '../../connectors/github/index.js';

/**
 * The fixer starts with a fresh context for each review round and gets only the major
 * findings. It may dispute a finding it thinks is wrong instead of changing code; the
 * next review weighs the dispute.
 */

export interface FixResponse {
  /** 1-based number of the finding. */
  finding: number;
  /** blocked: the fix is right but the fixer could not do it (a tool or permission was missing). */
  action: 'fixed' | 'disputed' | 'blocked';
  note: string;
}

export interface FixReport {
  summary: string;
  responses: FixResponse[];
  /** The whole PR description, rewritten to match the PR after this fix. */
  description: PrDescription;
}

export const FIX_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'responses', 'description'],
  properties: {
    summary: { type: 'string' },
    description: {
      type: 'object',
      additionalProperties: false,
      required: ['summary', 'product', 'decisions', 'dependencies', 'differsFromSpec', 'ownerMustDo', 'checked', 'notChecked'],
      properties: {
        summary: { type: 'string' },
        product: { type: 'array', items: { type: 'string' } },
        decisions: { type: 'array', items: { type: 'string' } },
        dependencies: { type: 'array', items: { type: 'string' } },
        differsFromSpec: { type: 'array', items: { type: 'string' } },
        ownerMustDo: { type: 'array', items: { type: 'string' } },
        checked: { type: 'array', items: { type: 'string' } },
        notChecked: { type: 'array', items: { type: 'string' } },
      },
    },
    responses: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['finding', 'action', 'note'],
        properties: {
          finding: { type: 'integer' },
          action: { type: 'string', enum: ['fixed', 'disputed', 'blocked'] },
          note: { type: 'string' },
        },
      },
    },
  },
} as const;

export function checkFixReport(value: unknown, count: number): FixReport {
  if (!value || typeof value !== 'object') throw new Error('fixer returned no report');
  const r = value as Record<string, unknown>;
  const responses = (Array.isArray(r['responses']) ? (r['responses'] as Record<string, unknown>[]) : [])
    .map((x) => ({ finding: Number(x['finding']), action: x['action'] === 'disputed' || x['action'] === 'blocked' ? x['action'] : 'fixed', note: String(x['note'] ?? '') }) as FixResponse)
    .filter((x) => Number.isInteger(x.finding) && x.finding >= 1 && x.finding <= count);
  const d = (r['description'] ?? {}) as Record<string, unknown>;
  const list = (k: string) => (Array.isArray(d[k]) ? (d[k] as unknown[]).map(String) : []);
  const description: PrDescription = {
    summary: String(d['summary'] ?? ''),
    product: list('product'),
    decisions: list('decisions'),
    dependencies: list('dependencies'),
    differsFromSpec: list('differsFromSpec'),
    ownerMustDo: list('ownerMustDo'),
    checked: list('checked'),
    notChecked: list('notChecked'),
  };
  return { summary: String(r['summary'] ?? ''), responses, description };
}

export function formatFinding(f: Finding, n: number): string {
  const where = f.line === null ? f.file : `${f.file}:${f.line}`;
  return `${n}. \`${where}\`: ${f.problem} Why: ${f.why} Suggested fix: ${f.fix}`;
}

export function buildFixerPrompt(prNumber: number, item: WorkItem | null, majors: Finding[], feedback: Feedback[] = [], currentDescription = '', build = ''): string {
  return [
    `You are fixing pull request #${prNumber} on Picnic. Its branch is checked out in this directory.`,
    item ? `It delivers issue #${item.number}, "${item.title}", and the OpenSpec change ${item.specPath ?? 'that the issue links to'}.` : '',
    '',
    'Read AGENTS.md, ARCHITECTURE.md and CODING_STANDARDS.md first. Use `git diff origin/main...HEAD` to see what the PR changes.',
    '',
    'A reviewer found these major problems:',
    '',
    ...majors.map((f, i) => formatFinding(f, i + 1)),
    '',
    ...(feedback.length > 0
      ? ['Some findings come from teammates. Here is what they wrote, in their own words; follow it closely:', '', formatFeedback(feedback), '']
      : []),
    'Rules:',
    '- Fix exactly these problems. Do not refactor, restyle or add anything else.',
    '- If a finding is wrong, do not change the code for it. Mark it "disputed" and say why, citing the docs or the spec.',
    '- If a finding is right but you cannot fix it here (a command is refused, a tool is missing), mark it "blocked" and say exactly what was refused. Do not mark it "disputed".',
    '- Delete files with `git rm <path>` (tracked) or `git clean -f <path>` (untracked). Leave no temporary files behind.',
    '- Last step: run `git status` and check each finding is really fixed there, for example deleted files show as deleted. Report only what `git status` shows.',
    '- Work only inside this directory. Do not commit, branch or push. The factory does that.',
    '- Before you finish, run `pnpm format`, then `pnpm check` and `pnpm test:e2e`, and fix every failure.',
    '',
    '',
    build ? `If a finding needs a person to check the Cloudflare build or deploy, you cannot open it, but put this link in your note and in "Owner must do" so they can: ${build.replace(/\*\*/g, '')}` : '',
    '',
    'Last task: update the PR description. It becomes the commit message on main, so it must describe the whole PR as it is after your fix, not only your fix. Start from the current description below. Remove anything no longer true (for example an "Owner must do" step that is already done, or a file that is gone), add what your fix changed, and keep everything still true. Fill `description` with the template parts; the factory adds the Spec and Issue lines.',
    '',
    'Current PR description:',
    '',
    currentDescription.trim() || '(empty)',
    '',
    'Answer with the structured report: one response for every finding number, a one-sentence summary, and the updated `description`.',
  ]
    .filter((l, i, all) => l !== '' || all[i - 1] !== '')
    .join('\n') + '\n';
}

export function buildFixerRetryPrompt(failure: string): string {
  return [
    'The checks still fail after your changes:',
    '',
    failure,
    '',
    'Fix this without changing anything else, run the checks again, and answer with the same structured report.',
  ].join('\n') + '\n';
}

export interface FixerOptions {
  /** Watches each run, for the dashboard. */
  watch?: WatchFactory;
  sandbox: SandboxMode;
  env: Record<string, string>;
  timeoutMs: number;
  model?: string;
  bin?: string;
}

export interface Fixer {
  run(input: { prompt: string; repoDir: string; sessionId?: string; findings: number; signal: AbortSignal }): Promise<{ report: FixReport; sessionId: string | null }>;
}

export function createFixer(o: FixerOptions): Fixer {
  return {
    async run({ prompt, repoDir, sessionId, findings, signal }) {
      const r = await runAgent({
        cwd: repoDir,
        prompt,
        args: writerArgs(o, FIX_SCHEMA),
        env: o.env,
        timeoutMs: o.timeoutMs,
        signal,
        persistSession: true,
        resume: sessionId,
        bin: o.bin,
        watch: o.watch?.(),
      });
      return { report: checkFixReport(r.structured, findings), sessionId: r.sessionId ?? sessionId ?? null };
    },
  };
}
