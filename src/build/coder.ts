import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import type { SandboxMode } from '../config.js';
import { formatDiscussion, type WorkItem } from '../issue.js';
import { runAgent, type WatchFactory } from './agent.js';

// ---------- What the coder hands back ----------

export interface CoderQuestion {
  question: string;
  options: string[];
  recommendation: string;
}

/**
 * The coder's final answer. Most fields mirror picnic's pull request template
 * (.github/pull_request_template.md), so the factory can fill it in without guessing.
 */
export interface CoderReport {
  status: 'done' | 'needs_feedback';
  /** One to three sentences: what a person can do now. */
  summary: string;
  product: string[];
  decisions: string[];
  dependencies: string[];
  differsFromSpec: string[];
  ownerMustDo: string[];
  notChecked: string[];
  /** Every open product question, asked together. Empty unless status is needs_feedback. */
  questions: CoderQuestion[];
}

const strings = { type: 'array', items: { type: 'string' } } as const;

export const CODER_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['status', 'summary', 'product', 'decisions', 'dependencies', 'differsFromSpec', 'ownerMustDo', 'notChecked', 'questions'],
  properties: {
    status: { type: 'string', enum: ['done', 'needs_feedback'] },
    summary: { type: 'string' },
    product: strings,
    decisions: strings,
    dependencies: strings,
    differsFromSpec: strings,
    ownerMustDo: strings,
    notChecked: strings,
    questions: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['question', 'options', 'recommendation'],
        properties: { question: { type: 'string' }, options: strings, recommendation: { type: 'string' } },
      },
    },
  },
} as const;

export function checkCoderReport(value: unknown): CoderReport {
  if (!value || typeof value !== 'object') throw new Error('coder returned no report');
  const r = value as Record<string, unknown>;
  const list = (k: string) => (Array.isArray(r[k]) ? (r[k] as unknown[]).map(String) : []);
  const status = r['status'] === 'needs_feedback' ? 'needs_feedback' : 'done';
  const questions = Array.isArray(r['questions'])
    ? (r['questions'] as Record<string, unknown>[]).map((q) => ({
        question: String(q['question'] ?? ''),
        options: Array.isArray(q['options']) ? q['options'].map(String) : [],
        recommendation: String(q['recommendation'] ?? ''),
      }))
    : [];
  // Asking for feedback with no questions would crash the run and throw the coder's work away.
  // Treat it as done: the checks and the validator then judge the work as usual.
  const noQuestions = status === 'needs_feedback' && questions.length === 0;
  return {
    status: noQuestions ? 'done' : status,
    summary: String(r['summary'] ?? ''),
    product: list('product'),
    decisions: list('decisions'),
    dependencies: list('dependencies'),
    differsFromSpec: list('differsFromSpec'),
    ownerMustDo: list('ownerMustDo'),
    notChecked: noQuestions
      ? [...list('notChecked'), 'The coder asked for feedback but gave no questions; the factory treated the work as done.']
      : list('notChecked'),
    questions,
  };
}

// ---------- Prompts ----------

const FINISH = [
  'When you finish, answer with the structured report:',
  '- `status`: "done", or "needs_feedback" if you have questions for the team.',
  '- `summary`: one to three sentences on what a person can do now.',
  '- `product`, `decisions`, `dependencies`, `differsFromSpec`, `ownerMustDo`, `notChecked`: the matching parts of `.github/pull_request_template.md`, one entry each, empty when there is nothing.',
  '- `questions`: every open question, each with its options and your recommendation.',
];

/** First round: everything the coder needs to know about the issue. */
export function buildCoderPrompt(item: WorkItem): string {
  const spec = item.specPath ?? '(the issue names no spec; look for its OpenSpec change under openspec/changes/)';
  const lines = [
    `You are building GitHub issue #${item.number} for Picnic, the app in this directory. A teammate reviews your work as a pull request.`,
    '',
    'Read these before you change anything:',
    '- AGENTS.md, ARCHITECTURE.md, CODING_STANDARDS.md and GLOSSARY.md.',
    `- The OpenSpec change this issue delivers: ${spec} (proposal.md, design.md, tasks.md and every specs/*/spec.md in it).`,
    '',
    `## The issue: ${item.title}`,
    '',
    item.body.trim(),
    '',
  ];
  if (item.discussion.length > 0) {
    lines.push(
      '## Discussion on the issue, oldest first',
      '',
      'Answers here override your earlier guesses. If the factory asked questions earlier, the team answered them here.',
      '',
      formatDiscussion(item.discussion),
      '',
    );
  }
  lines.push(
    '## Rules',
    '',
    '- Build only what this issue asks for. Other issues cover the rest of the change.',
    '- If the branch already has work from an earlier run, continue from it.',
    '- Work only inside this directory.',
    '- Do not edit PRODUCT.md, MISSION.md, GLOSSARY.md or the OpenSpec specs. You may tick the tasks.md boxes that this issue completes.',
    '- Do not commit, branch or push. The factory does that.',
    '- Delete files with `git rm <path>` (tracked) or `git clean -f <path>` (untracked). Before you finish, delete every temporary file you made, such as debug configs and scripts. Everything left in the folder ends up in the pull request.',
    '- Last step: run `git status` and check every changed file belongs to the issue. No tool output (`.playwright-mcp/`, screenshots, logs), no debug files.',
    '- Before you finish, run `pnpm format`, then `pnpm check` and `pnpm test:e2e`, and fix every failure. Before the first `pnpm test:e2e`, run `pnpm --filter @picnic/web exec playwright install webkit`.',
    '',
    '## Questions',
    '',
    'The team answers questions in the GitHub issue, so you may ask them. Ask only about product behaviour that the issue, the spec and the docs leave open, and where a wrong guess would be costly to undo. Decide small and technical choices yourself, following the docs, and list them under `decisions`.',
    'Do not stop at the first question. Build everything the questions do not block, collect every question, then finish once with status "needs_feedback" and all of them together. The factory posts them as one comment, and you continue when the team replies.',
    '',
    ...FINISH,
  );
  return lines.join('\n') + '\n';
}

/** Later rounds continue the same session, so they only carry what went wrong. */
export function buildFixPrompt(round: number, failures: string[]): string {
  return [
    `Round ${round}. The factory ran the checks and a tester on your work, and found these problems:`,
    '',
    // Keep line breaks: evidence (steps, console errors) is easier to follow on its own lines.
    ...failures.map((f) => `- ${f.trim().replace(/\n+/g, '\n  ')}`),
    '',
    'Reproduce each problem before you change anything. The tester used the production build (`pnpm --filter @picnic/web build`, then serve apps/web/dist) in WebKit on an iPhone 15. You can do the same with Playwright from apps/web.',
    'Fix what you can reproduce. Do not make speculative changes: if you cannot reproduce a problem, change nothing for it, and list it under `notChecked` with what you tried and what you saw. A wrong guess costs more than an unfixed report.',
    'The same rules apply. Run `pnpm format`, `pnpm check` and `pnpm test:e2e` again before you finish.',
    '',
    ...FINISH,
  ].join('\n') + '\n';
}

// ---------- Running it ----------

export interface CoderOptions {
  /** Watches each run, for the dashboard. */
  watch?: WatchFactory;
  sandbox: SandboxMode;
  env: Record<string, string>;
  timeoutMs: number;
  model?: string;
  bin?: string;
}

/** Hosts the coder's commands may reach when sandboxed: package registry and Playwright's browser downloads. */
export const CODER_DOMAINS = ['registry.npmjs.org', 'cdn.playwright.dev', 'playwright.download.prss.microsoft.com', 'playwright.azureedge.net'];

/**
 * Prefix rules for Bash when there is no OS sandbox. NOT a real boundary: `pnpm check`
 * runs scripts from package.json, which the coder can edit.
 */
const UNSANDBOXED_BASH = [
  'Bash(pnpm install)',
  'Bash(pnpm install *)',
  'Bash(pnpm add *)',
  'Bash(pnpm remove *)',
  'Bash(pnpm check)',
  'Bash(pnpm format)',
  'Bash(pnpm test:e2e)',
  'Bash(pnpm --filter *)',
  'Bash(pnpm exec openspec *)',
  'Bash(pnpm exec tsc *)',
  'Bash(pnpm exec vitest *)',
  // Deleting through git keeps it inside the repo: tracked files, and named untracked ones.
  'Bash(git rm *)',
  'Bash(git mv *)',
  'Bash(git clean -f *)',
  'Bash(git status *)',
  'Bash(git diff *)',
  'Bash(git log *)',
  'Bash(ls *)',
  'Bash(mkdir *)',
];

/** Places on this box the coder's commands must never read: the factory and the shared logins. */
export function secretDirs(realHome = homedir()): string[] {
  return ['/workspace', ...['.config', '.claude', '.ssh', '.git-credentials', '.gitconfig', '.npmrc'].map((p) => join(realHome, p))];
}

export function coderSettings(o: Pick<CoderOptions, 'sandbox'>, realHome = homedir()): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  if (o.sandbox === 'required') {
    settings['sandbox'] = {
      enabled: true,
      failIfUnavailable: true,
      allowUnsandboxedCommands: false,
      autoAllowBashIfSandboxed: true,
      filesystem: { denyRead: secretDirs(realHome).map((d) => resolve(d)) },
      network: { allowedDomains: CODER_DOMAINS },
    };
  }
  return settings;
}

export function coderArgs(o: Pick<CoderOptions, 'sandbox' | 'model'>): string[] {
  return writerArgs(o, CODER_REPORT_SCHEMA);
}

/** Tools for an agent that edits the product (coder, fixer), answering with `schema`. */
export function writerArgs(o: Pick<CoderOptions, 'sandbox' | 'model'>, schema: object): string[] {
  const allowed = ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...(o.sandbox === 'required' ? ['Bash'] : UNSANDBOXED_BASH)];
  const args = [
    '--tools',
    'Bash,Read,Edit,Write,Glob,Grep',
    '--allowedTools',
    allowed.join(','),
    '--strict-mcp-config',
    '--settings',
    JSON.stringify(coderSettings(o)),
    '--json-schema',
    JSON.stringify(schema),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

export interface CoderRun {
  prompt: string;
  repoDir: string;
  /** Continue this session (later rounds). */
  sessionId?: string;
  signal: AbortSignal;
}

export interface Coder {
  run(input: CoderRun): Promise<{ report: CoderReport; sessionId: string | null }>;
}

/** The real coder: Claude Code CLI, headless, cwd = the product clone. */
export function createClaudeCoder(o: CoderOptions): Coder {
  return {
    async run({ prompt, repoDir, sessionId, signal }) {
      const r = await runAgent({
        cwd: repoDir,
        prompt,
        args: coderArgs(o),
        env: o.env,
        timeoutMs: o.timeoutMs,
        signal,
        persistSession: true,
        resume: sessionId,
        bin: o.bin,
        watch: o.watch?.(),
      });
      return { report: checkCoderReport(r.structured), sessionId: r.sessionId ?? sessionId ?? null };
    },
  };
}
