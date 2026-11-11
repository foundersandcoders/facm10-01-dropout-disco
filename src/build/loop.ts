import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { Bus, ValidatorReport } from '../types.js';
import { ingestAssumptions, readAssumptionLines } from './assumptions.js';
import { buildCoderPrompt } from './coder.js';
import { commitProductChanges } from './git.js';
import { normalizeReport } from './validator.js';
import type { Coder, Logger, ScenarioInput, Validator } from './types.js';

export interface LoopDeps {
  config: Pick<Config, 'maxRounds' | 'passThreshold' | 'productDir' | 'previewUrl'>;
  q: Queries;
  bus: Bus;
  coder: Coder;
  validator: Validator;
  /** Publishes a passing build output. */
  publish: (distDir: string) => Promise<void>;
  scenariosDir: string;
  /** Every coder prompt is written here as `build-<id>-round-<n>.txt`, if set. */
  promptLogDir?: string;
  log?: Logger;
}

export interface LoopRun {
  buildId: number;
  chatId: string;
  /** True once a newer spec commit has been enqueued. Checked between steps. */
  isStale: () => boolean;
  signal: AbortSignal;
}

export interface LoopOutcome {
  status: 'passed' | 'failed' | 'stale';
  /** Null only if no validation happened. */
  score: number | null;
  failures: string[];
  rounds: number;
}

const MAX_FEEDBACK_ITEMS = 20;
const MAX_FEEDBACK_CHARS = 600;
const MAX_FAILURE_CHARS = 200;
/** Scenario strings shorter than this are too generic to redact ("2", "Tap +"). */
const MIN_REDACT_CHARS = 8;

const squash = (s: string) => s.replace(/\s+/g, ' ').trim();
const shorten = (s: string, n: number) => (s.length <= n ? s : s.slice(0, n - 1).trimEnd() + '…');

/**
 * Removes verbatim scenario text from a string that is about to be shown to the coder.
 * The validator agent is told not to quote scenarios in `observed`; this is the
 * mechanical backstop. It catches copies (any case, any whitespace), not paraphrases.
 */
export function redactScenarioText(text: string, scenarios: ScenarioInput[]): string {
  const needles = new Set<string>();
  for (const s of scenarios) {
    for (const piece of [s.title, s.expected, ...s.steps]) {
      const p = squash(piece);
      if (p.length >= MIN_REDACT_CHARS) needles.add(p);
    }
  }
  let out = squash(text);
  // Longest first, so a title that contains a step is removed whole.
  for (const needle of [...needles].sort((a, b) => b.length - a.length)) {
    const pattern = needle
      .split(' ')
      .map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
      .join('\\s+');
    out = out.replace(new RegExp(pattern, 'gi'), '[redacted]');
  }
  return out;
}

/** What the coder gets to see about a failed round. Only `observed` and build errors. */
export function coderFeedback(report: ValidatorReport, buildError: string | undefined, scenarios: ScenarioInput[]): string[] {
  if (buildError) return [shorten(redactScenarioText(buildError, scenarios), 1600)];
  const items = report.results
    .filter((r) => !r.pass && squash(r.observed) !== '')
    .map((r) => shorten(redactScenarioText(r.observed, scenarios), MAX_FEEDBACK_CHARS));
  if (!report.smokeOk) items.unshift('The app does not load cleanly: the page is blank or broken, or the browser console shows errors.');
  if (items.length === 0) items.push('A tester found the app does not behave as SPEC.md describes. Re-read the spec and check every requirement.');
  return [...new Set(items)].slice(0, MAX_FEEDBACK_ITEMS);
}

/** Short failure strings for the chat (`build_finished.failures`). */
export function failureSummary(report: ValidatorReport, buildError: string | undefined): string[] {
  if (buildError) return [shorten(squash(buildError), MAX_FAILURE_CHARS)];
  const items = report.results.filter((r) => !r.pass && squash(r.observed) !== '').map((r) => shorten(squash(r.observed), MAX_FAILURE_CHARS));
  if (!report.smokeOk && items.length === 0) items.push('The app does not load cleanly (blank page or console errors).');
  return [...new Set(items)];
}

const errorText = (err: unknown) => shorten(squash(err instanceof Error ? err.message : String(err)), MAX_FAILURE_CHARS);

/**
 * One build: coder -> commit -> assumptions -> validator, repeated until the score
 * reaches the threshold or the round limit is hit. Persists round, score and report as
 * it goes. Never throws: a crash anywhere comes back as `failed` with the error text.
 */
export async function runBuildLoop(deps: LoopDeps, run: LoopRun): Promise<LoopOutcome> {
  const { config, q } = deps;
  const log = deps.log ?? (() => {});
  const maxRounds = Math.max(1, Math.floor(config.maxRounds));
  let score: number | null = null;
  let failures: string[] = [];
  let feedback: string[] = [];
  let round = 0;

  try {
    for (round = 1; round <= maxRounds; round++) {
      if (run.signal.aborted) throw new Error('build aborted');
      q.updateBuild(run.buildId, { round });

      // ----- coder -----
      const prompt = buildCoderPrompt({
        scaffold: !existsSync(join(config.productDir, 'package.json')),
        round,
        feedback,
      });
      if (deps.promptLogDir) {
        try {
          mkdirSync(deps.promptLogDir, { recursive: true });
          writeFileSync(join(deps.promptLogDir, `build-${run.buildId}-round-${round}.txt`), prompt);
        } catch (err) {
          log(`[build ${run.buildId}] cannot log coder prompt: ${errorText(err)}`);
        }
      }
      const assumptionsBefore = readAssumptionLines(config.productDir);
      log(`[build ${run.buildId}] round ${round}: coder`);
      await deps.coder.run({ prompt, productDir: config.productDir, signal: run.signal });
      await commitProductChanges(config.productDir, `Build ${run.buildId} round ${round}`);

      // ----- assumptions -----
      const raised = ingestAssumptions({
        productDir: config.productDir,
        before: assumptionsBefore,
        q,
        bus: deps.bus,
        chatId: run.chatId,
      });
      if (raised.length > 0) log(`[build ${run.buildId}] coder assumptions: ${raised.join(', ')}`);

      // ----- validator -----
      const scenarios: ScenarioInput[] = q
        .listScenarios({ activeOnly: true })
        .map((s) => ({ id: s.id, title: s.title, steps: s.steps, expected: s.expected }));
      log(`[build ${run.buildId}] round ${round}: validator (${scenarios.length} scenarios)`);
      const out = await deps.validator.validate({
        productDir: config.productDir,
        scenarios,
        scenariosDir: deps.scenariosDir,
        signal: run.signal,
      });
      const report = normalizeReport(out.report);
      score = report.score;
      q.updateBuild(run.buildId, { score, report });
      failures = failureSummary(report, out.buildError);

      if (report.smokeOk && score >= config.passThreshold) {
        if (run.isStale()) return { status: 'stale', score, failures, rounds: round };
        if (!out.distDir) throw new Error('validator passed the build but returned no build output');
        await deps.publish(out.distDir);
        return { status: 'passed', score, failures, rounds: round };
      }
      // No point polishing a build nobody will see.
      if (run.isStale()) return { status: 'stale', score, failures, rounds: round };
      feedback = coderFeedback(report, out.buildError, scenarios);
    }
    if (failures.length === 0) failures = ['The build did not reach the pass threshold.'];
    return { status: 'failed', score, failures, rounds: maxRounds };
  } catch (err) {
    log(`[build ${run.buildId}] round ${round} crashed: ${errorText(err)}`);
    if (run.isStale()) return { status: 'stale', score, failures: [errorText(err)], rounds: round };
    return { status: 'failed', score, failures: [errorText(err)], rounds: round };
  }
}
