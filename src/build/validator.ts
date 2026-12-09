import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkItem } from '../issue.js';
import { runAgent, type WatchFactory } from './agent.js';
import { InfraError } from './checks.js';
import { run, tail } from './proc.js';
import { serveStatic } from './serve.js';

/**
 * The independent check. The coder writes picnic's e2e test itself, so a green test can
 * be bent to pass; this agent uses the built app as a person would, on an emulated
 * iPhone in WebKit (picnic's target), against the issue's acceptance criteria and the
 * OpenSpec scenarios. The criteria are not hidden from the coder (they are in the issue).
 */

/** Pinned; checked with `npx @playwright/mcp@0.0.85 --help`. */
export const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.85';
/** Same device as picnic's playwright.config.ts. */
export const DEVICE = 'iPhone 15';
/** Where `pnpm check` leaves the built app. */
export const DIST_DIR = 'apps/web/dist';

export type CriterionVerdict = 'pass' | 'fail' | 'not_checkable';

export interface CriterionResult {
  /** 1-based index into WorkItem.criteria. */
  criterion: number;
  verdict: CriterionVerdict;
  /** How it was checked: "browser" or "code". */
  method: 'browser' | 'code';
  /** What the tester saw, in plain words. Shown to the coder and in the PR. */
  observed: string;
  /** For a failure: the exact steps, what the screen showed word for word, and any console errors verbatim. Enough to reproduce. */
  evidence: string;
}

export interface ValidatorReport {
  /** False when the agent's browser could not start. That is this box's problem, never the coder's. */
  browserWorked: boolean;
  smokeOk: boolean;
  /** What loading the page showed: the URL, what rendered, and every console error verbatim. */
  smokeDetail: string;
  results: CriterionResult[];
}

export const REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['browserWorked', 'smokeOk', 'smokeDetail', 'results'],
  properties: {
    browserWorked: { type: 'boolean' },
    smokeOk: { type: 'boolean' },
    smokeDetail: { type: 'string' },
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['criterion', 'verdict', 'method', 'observed', 'evidence'],
        properties: {
          criterion: { type: 'integer' },
          verdict: { type: 'string', enum: ['pass', 'fail', 'not_checkable'] },
          method: { type: 'string', enum: ['browser', 'code'] },
          observed: { type: 'string' },
          evidence: { type: 'string' },
        },
      },
    },
  },
} as const;

/** Strict check: one result per criterion, no extras, no repeats. */
export function checkReport(value: unknown, criteriaCount: number): ValidatorReport {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('report is not an object');
  const o = value as Record<string, unknown>;
  if (typeof o['smokeOk'] !== 'boolean') throw new Error('"smokeOk" must be a boolean');
  const browserWorked = o['browserWorked'] !== false;
  if (!Array.isArray(o['results'])) throw new Error('"results" must be an array');
  const seen = new Set<number>();
  const results = (o['results'] as Record<string, unknown>[]).map((r, i) => {
    const n = r['criterion'];
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > criteriaCount) throw new Error(`results[${i}].criterion is not 1..${criteriaCount}`);
    if (seen.has(n)) throw new Error(`criterion ${n} appears twice`);
    seen.add(n);
    const verdict = r['verdict'];
    if (verdict !== 'pass' && verdict !== 'fail' && verdict !== 'not_checkable') throw new Error(`results[${i}].verdict is invalid`);
    const method = r['method'] === 'code' ? 'code' : 'browser';
    return { criterion: n, verdict, method, observed: String(r['observed'] ?? ''), evidence: String(r['evidence'] ?? '') } satisfies CriterionResult;
  });
  for (let n = 1; n <= criteriaCount; n++) if (!seen.has(n)) throw new Error(`no result for criterion ${n}`);
  return { browserWorked, smokeOk: o['smokeOk'], smokeDetail: String(o['smokeDetail'] ?? ''), results: results.sort((a, b) => a.criterion - b.criterion) };
}

/** Passes when the app loads cleanly and no checkable criterion fails. */
export function reportPassed(r: ValidatorReport): boolean {
  return r.smokeOk && r.results.every((x) => x.verdict !== 'fail');
}

export function buildValidatorPrompt(item: WorkItem, url: string, retryReason?: string): string {
  const lines = [
    `You are testing Picnic, a mobile-first web app, for GitHub issue #${item.number}: "${item.title}".`,
    `The build is served at ${url}. The browser emulates an ${DEVICE} in WebKit. Never open any other site.`,
    'The source code is in the current directory. You can read it but not change it, and you must not create files in it.',
    '',
    `Read the OpenSpec change ${item.specPath ?? 'that the issue links to'} for the scenarios (WHEN/THEN) that the criteria refer to.`,
    '',
    'If the browser cannot start or open the URL at all, stop: set `browserWorked` to false, `smokeOk` to false, every criterion to "not_checkable", and say what the browser tools reported. Never mark the app as broken because your browser failed.',
    '',
    'Smoke check first: open the URL and confirm the page shows real content and the browser console shows no errors. That decides `smokeOk`. In `smokeDetail`, write what you saw: what rendered, and every console error copied word for word with its source. Write it even when the check passes.',
    '',
    'Then judge each acceptance criterion:',
    ...item.criteria.map((c, i) => `${i + 1}. ${c}`),
    '',
    'How to judge:',
    '- Prefer the browser. Act as a person would: tap and type through the UI only, and never set state with scripts unless the criterion itself says to use developer tools. Start each check from a fresh page.',
    '- A criterion about code (a schema, a unit test, a file) may be checked by reading the code; set `method` to "code".',
    '- Be strict. If any part of a criterion fails, the criterion fails.',
    '- Use "not_checkable" only for checks that need something you do not have, such as a real phone, a second device or a deployed preview. Say what is needed.',
    '- `observed`: one or two plain sentences on what actually happened, for example "After a reload the list Festival weekend was missing from Home."',
    '- `evidence`, for every failure: a developer who was not there must be able to reproduce it from this alone. Give the exact steps you took (what you tapped or typed, in order), what the screen showed word for word, the console errors verbatim, and the file and line if you read the code. Leave it empty for a pass.',
    '',
    'Answer with the structured report: one result for every criterion number, and no others.',
  ];
  if (retryReason) lines.push('', `Your previous answer was rejected: ${retryReason}. Answer again.`);
  return lines.join('\n') + '\n';
}

export interface ValidatorOptions {
  /** Where the browser tool writes snapshots and screenshots. Never inside the product repo. */
  outputDir: string;
  /** Watches each run, for the dashboard. */
  watch?: WatchFactory;
  env: Record<string, string>;
  timeoutMs: number;
  model?: string;
  bin?: string;
}

export function validatorArgs(url: string, o: Pick<ValidatorOptions, 'model' | 'outputDir'>): string[] {
  const mcp = {
    command: 'npx',
    args: ['-y', PLAYWRIGHT_MCP, '--headless', '--isolated', '--browser', 'webkit', '--device', DEVICE, '--allowed-origins', new URL(url).origin, '--output-dir', o.outputDir],
  };
  const args = [
    // Read-only file tools for the code and the spec. No Bash, no Edit, no web access.
    '--tools',
    'Read,Glob,Grep',
    '--allowedTools',
    'Read,Glob,Grep,mcp__playwright',
    '--strict-mcp-config',
    '--mcp-config',
    JSON.stringify({ mcpServers: { playwright: mcp } }),
    '--json-schema',
    JSON.stringify(REPORT_SCHEMA),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

export interface Validator {
  validate(item: WorkItem, repoDir: string, signal: AbortSignal): Promise<ValidatorReport>;
}

/** Serves the build that `pnpm check` made on a free port and runs the browser agent (one retry on a malformed report). */
export function createValidator(o: ValidatorOptions): Validator {
  return {
    async validate(item, repoDir, signal) {
      const dist = join(repoDir, DIST_DIR);
      if (!existsSync(join(dist, 'index.html'))) throw new Error(`${DIST_DIR}/index.html is missing after pnpm check`);
      const server = await serveStatic(dist, 0);
      try {
        let reason: string | undefined;
        for (let attempt = 0; attempt < 2; attempt++) {
          const r = await runAgent({
            cwd: repoDir,
            prompt: buildValidatorPrompt(item, server.url, reason),
            args: validatorArgs(server.url, o),
            env: o.env,
            timeoutMs: o.timeoutMs,
            signal,
            bin: o.bin,
        watch: o.watch?.(),
          });
          let report: ValidatorReport;
          try {
            report = checkReport(r.structured, item.criteria.length);
          } catch (err) {
            reason = err instanceof Error ? err.message : String(err);
            continue;
          }
          if (!report.browserWorked) {
            throw new InfraError(`the validator's browser did not start: ${report.results[0]?.observed ?? 'no detail'}. Run npm run doctor.`);
          }
          return report;
        }
        throw new Error(`validator returned an invalid report twice: ${reason}`);
      } finally {
        await server.close();
      }
    },
  };
}

/**
 * The browser tool bundles its own Playwright, which can need a different WebKit build
 * from the product's. Installs it into the agents' cache; quick when it is already there.
 */
export async function ensureValidatorBrowser(env: Record<string, string>, cwd: string, signal?: AbortSignal): Promise<void> {
  const r = await run('npx', ['-y', `--package=${PLAYWRIGHT_MCP}`, 'playwright-core', 'install', 'webkit'], { cwd, env, timeoutMs: 15 * 60_000, signal });
  if (r.code !== 0) throw new InfraError(`could not install the validator's WebKit: ${tail(r.stderr || r.stdout, 600)}`);
}
