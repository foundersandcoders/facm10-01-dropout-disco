import { execFile } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { Config } from '../config.js';
import type { DecisionRow } from '../db/index.js';
import type { SpecChange } from './apply.js';
import { createToolCaller, ModelOutputError, type ToolCaller } from './model.js';

const exec = promisify(execFile);

export interface SpecWriteInput {
  /** Current SPEC.md, or null if this is the first spec. */
  currentSpec: string | null;
  /** The behaviour changes to fold in. Never empty. */
  changes: SpecChange[];
  /** Every decision as it is in the database now (source of truth for the Decisions section). */
  decisions: DecisionRow[];
}

export interface SpecWriteOutput {
  /** The complete new SPEC.md. */
  spec: string;
  /** One line saying what changed; becomes the commit subject. */
  summary: string;
}

/**
 * The model half of the spec writer: full-file rewrite of SPEC.md. Writing the file and
 * committing it is done by `commitSpec`, so a mock only has to return text.
 */
export type SpecWriter = (input: SpecWriteInput) => Promise<SpecWriteOutput>;

export const SPEC_SECTIONS = ['Summary', 'Requirements', 'Decisions', 'Out of scope'] as const;

export function missingSections(spec: string): string[] {
  return SPEC_SECTIONS.filter((s) => !new RegExp(`^#{1,3}\\s*${s}\\s*$`, 'im').test(spec));
}

// ---------- Real model ----------

export const SPEC_WRITER_SYSTEM = `You maintain SPEC.md, the written product spec of one mobile-first single-page web app
(Vite + React + TypeScript, no backend, state in localStorage). A coding agent builds the
app from this file alone, so it must be complete, precise and self-contained.

You are given the current SPEC.md (if any), a list of changes that product owners asked
for, and the current state of every product decision. Return the full new SPEC.md through
the \`write_spec\` tool.

The spec has exactly these sections, in this order, each as a "## " heading under one
"# " title:
- Summary: two or three sentences on what the app is.
- Requirements: a numbered list. One testable behaviour per item.
- Decisions: one line per decision: id, the question in a few words, the current choice,
  and its status (assumed, confirmed or contested). Use the decision list you are given;
  it is the source of truth.
- Out of scope: things explicitly not being built.

Rules:
- Apply every change you are given. Keep everything else as it is; do not reword or
  renumber requirements that did not change, except to remove a contradiction.
- Requirements must reflect the current choice of every assumed or confirmed decision.
  When a decision's choice changes, update the requirements that depend on it.
- A contested decision is listed in Decisions but changes no requirement: the current
  behaviour stays until someone decides.
- Never invent requirements, features or constraints nobody asked for. If something is
  unspecified, leave it unspecified.
- Describe behaviour, not implementation. Do not mention chat messages, people's names,
  tests or scenarios.
- \`summary\` is one line of at most 72 characters saying what changed, in the imperative
  ("Add shared shopping list", "D1: enter a name instead of a link").`;

export const SPEC_TOOL = {
  name: 'write_spec',
  description: 'Return the complete new SPEC.md and a one-line summary of what changed.',
  input_schema: {
    type: 'object' as const,
    properties: {
      summary: { type: 'string', description: 'One line, at most 72 characters, saying what changed.' },
      spec: { type: 'string', description: 'The full new content of SPEC.md (markdown).' },
    },
    required: ['summary', 'spec'],
    additionalProperties: false,
  },
};

function describeChange(c: SpecChange): string {
  switch (c.kind) {
    case 'requirement':
      return `New or changed requirement: ${c.text}`;
    case 'rule':
      return `Rule the spec was missing: ${c.text}`;
    case 'decision': {
      const verb =
        c.change === 'raised'
          ? 'New decision, assumed by default'
          : c.change === 'confirmed'
            ? 'Decision confirmed'
            : 'Decision changed';
      return `${verb}: ${c.decisionId} "${c.question}" -> "${c.choice}"${c.reason ? ` (reason: ${c.reason})` : ''}`;
    }
  }
}

export function renderSpecRequest(input: SpecWriteInput): string {
  const decisions =
    input.decisions.length === 0
      ? '(none)'
      : input.decisions
          .map((d) => `${d.id} | ${d.question} | current choice: "${d.chosen}" | status: ${d.status}`)
          .join('\n');
  return [
    `<current_spec>\n${input.currentSpec ?? '(none yet: write the first spec from the changes below)'}\n</current_spec>`,
    `<changes>\n${input.changes.map((c, i) => `${i + 1}. ${describeChange(c)}`).join('\n')}\n</changes>`,
    `<decisions>\n${decisions}\n</decisions>`,
    'Call the `write_spec` tool exactly once with the full new SPEC.md. Do not answer in plain text.',
  ].join('\n\n');
}

export function createModelSpecWriter(
  config: Pick<Config, 'anthropicApiKey' | 'intakeModel'>,
  callTool: ToolCaller = createToolCaller(config),
): SpecWriter {
  return async (input) => {
    const base = renderSpecRequest(input);
    let problem = '';
    for (let attempt = 0; attempt < 2; attempt++) {
      const user = problem ? `${base}\n\nYour previous attempt was rejected: ${problem}` : base;
      try {
        const out = (await callTool({ system: SPEC_WRITER_SYSTEM, user, tool: SPEC_TOOL })) as Partial<SpecWriteOutput>;
        if (typeof out?.spec !== 'string' || typeof out.summary !== 'string') {
          problem = 'the tool input must have string fields `summary` and `spec`.';
          continue;
        }
        const missing = missingSections(out.spec);
        if (missing.length === 0) return { spec: out.spec, summary: out.summary };
        problem = `the spec is missing these "## " sections: ${missing.join(', ')}.`;
      } catch (err) {
        if (!(err instanceof ModelOutputError)) throw err;
        problem = `${err.message}.`;
      }
    }
    throw new Error(`Spec writer failed twice: ${problem}`);
  };
}

// ---------- Git ----------

export function oneLineSummary(summary: string, changes: SpecChange[]): string {
  const line = (summary.split('\n').find((l) => l.trim() !== '') ?? '').replace(/\s+/g, ' ').trim();
  if (line) return line.length > 100 ? `${line.slice(0, 97)}...` : line;
  return `Update spec (${changes.length} change${changes.length === 1 ? '' : 's'})`;
}

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await exec('git', args, { cwd: dir });
  return stdout.trim();
}

/** `git` with a few retries, for when the coder holds index.lock in the same repo. */
async function gitRetry(dir: string, args: string[]): Promise<string> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await git(dir, args);
    } catch (err) {
      const stderr = String((err as { stderr?: unknown }).stderr ?? '');
      if (attempt >= 4 || !stderr.includes('index.lock')) throw err;
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }
}

async function identityArgs(dir: string): Promise<string[]> {
  const has = async (key: string) => {
    try {
      return (await git(dir, ['config', key])) !== '';
    } catch {
      return false;
    }
  };
  const args: string[] = [];
  if (!(await has('user.name'))) args.push('-c', 'user.name=factory');
  if (!(await has('user.email'))) args.push('-c', 'user.email=factory@localhost');
  return args;
}

/**
 * Writes SPEC.md and commits only that file in the product repo.
 * Commit message: the one-line summary, then the causing event ids.
 * Returns the new commit hash, or null if the content did not change.
 */
export async function commitSpec(
  productDir: string,
  spec: string,
  summary: string,
  eventIds: number[],
): Promise<string | null> {
  // Guard: productDir must be its own repo, or git would commit into a parent repo.
  let top: string;
  try {
    top = await git(productDir, ['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`Product dir ${productDir} is not a git repository`);
  }
  if (realpathSync(top) !== realpathSync(productDir)) {
    throw new Error(`Product dir ${productDir} is not the root of its own git repository (found ${top})`);
  }

  const path = join(productDir, 'SPEC.md');
  const content = spec.endsWith('\n') ? spec : `${spec}\n`;
  if (existsSync(path) && readFileSync(path, 'utf8') === content) {
    // Unchanged on disk; still commit if an earlier attempt wrote it without committing.
    if ((await git(productDir, ['status', '--porcelain', '--', 'SPEC.md'])) === '') return null;
  }
  writeFileSync(path, content);

  const ids = [...new Set(eventIds)].sort((a, b) => a - b);
  await gitRetry(productDir, ['add', '--', 'SPEC.md']);
  await gitRetry(productDir, [
    ...(await identityArgs(productDir)),
    'commit',
    '--quiet',
    '-m',
    summary,
    '-m',
    `Events: ${ids.join(', ')}`,
    '--',
    'SPEC.md',
  ]);
  return git(productDir, ['rev-parse', 'HEAD']);
}
