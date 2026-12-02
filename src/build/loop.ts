import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { WorkItem } from '../issue.js';
import type { Phase } from '../status.js';
import { type ChecksOutcome } from './checks.js';
import { buildCoderPrompt, buildFixPrompt, type Coder, type CoderReport } from './coder.js';
import { reportPassed, type ValidatorReport, type Validator } from './validator.js';

export type Logger = (message: string) => void;

export interface LoopDeps {
  coder: Coder;
  checks: (repoDir: string, signal: AbortSignal) => Promise<ChecksOutcome>;
  validator: Validator;
  maxRounds: number;
  /** Prompts and reports of every round are written here, for later assessment. */
  runDir: string;
  log?: Logger;
  /** Told when each step starts, for the dashboard. */
  onPhase?: (phase: Phase, round: number) => void;
}

export interface LoopOutcome {
  status: 'passed' | 'failed' | 'needs_feedback';
  rounds: number;
  /** The coder's last report. */
  coder: CoderReport;
  checks: ChecksOutcome | null;
  validation: ValidatorReport | null;
  /** What was still wrong at the end. Empty when passed or waiting for feedback. */
  failures: string[];
}

const shorten = (s: string, n: number) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length <= n ? t : t.slice(0, n - 1) + '…';
};

/** What the coder (and the PR) are told went wrong. */
export function describeFailures(item: WorkItem, checks: ChecksOutcome | null, validation: ValidatorReport | null): string[] {
  if (checks && !checks.ok) {
    const failed = checks.results.find((r) => !r.ok)!;
    return [`\`${failed.name}\` failed:\n${failed.output}`];
  }
  if (!validation) return [];
  const out: string[] = [];
  // Pass on the tester's own evidence. A generic sentence here once cost two rounds of guessing.
  if (!validation.smokeOk) out.push(`The app did not load cleanly in the tester's WebKit (iPhone 15). What the tester saw: ${validation.smokeDetail || 'no detail given'}`);
  for (const r of validation.results) {
    if (r.verdict !== 'fail') continue;
    const evidence = r.evidence.trim() ? `\n  Evidence: ${r.evidence.trim()}` : '';
    out.push(`Criterion ${r.criterion} ("${shorten(item.criteria[r.criterion - 1] ?? '', 120)}"): ${r.observed}${evidence}`);
  }
  return out;
}

/**
 * One issue: coder -> picnic's checks -> browser validator, repeated with only the
 * failures until everything passes or the round limit is hit. Rounds after the first
 * resume the coder's session, so it remembers what it did. Stops early when the coder
 * asks questions. Throws on crashes and infra problems; the runner reports those.
 */
export async function runIssueLoop(item: WorkItem, repoDir: string, deps: LoopDeps, signal: AbortSignal): Promise<LoopOutcome> {
  const log = deps.log ?? (() => {});
  const phase = deps.onPhase ?? (() => {});
  mkdirSync(deps.runDir, { recursive: true });
  const save = (name: string, data: unknown) =>
    writeFileSync(join(deps.runDir, name), typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n');

  let sessionId: string | undefined;
  let failures: string[] = [];
  let coder!: CoderReport;
  let checks: ChecksOutcome | null = null;
  let validation: ValidatorReport | null = null;

  for (let round = 1; round <= deps.maxRounds; round++) {
    const prompt = round === 1 ? buildCoderPrompt(item) : buildFixPrompt(round, failures);
    save(`round-${round}-coder-prompt.md`, prompt);
    log(`#${item.number} round ${round}: coder`);
    phase('coder', round);
    const c = await deps.coder.run({ prompt, repoDir, sessionId, signal });
    coder = c.report;
    sessionId = c.sessionId ?? sessionId;
    save(`round-${round}-coder-report.json`, coder);
    if (coder.status === 'needs_feedback') {
      return { status: 'needs_feedback', rounds: round, coder, checks, validation, failures: [] };
    }

    log(`#${item.number} round ${round}: checks`);
    phase('checks', round);
    checks = await deps.checks(repoDir, signal);
    save(`round-${round}-checks.json`, checks);
    validation = null;
    if (checks.ok) {
      log(`#${item.number} round ${round}: validator (${item.criteria.length} criteria)`);
      phase('validator', round);
      validation = await deps.validator.validate(item, repoDir, signal);
      save(`round-${round}-validation.json`, validation);
      if (reportPassed(validation)) return { status: 'passed', rounds: round, coder, checks, validation, failures: [] };
    }
    failures = describeFailures(item, checks, validation);
    log(`#${item.number} round ${round}: ${failures.length} problem(s)`);
  }
  return { status: 'failed', rounds: deps.maxRounds, coder, checks, validation, failures };
}
