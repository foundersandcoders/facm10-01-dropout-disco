import { join } from 'node:path';
import { buildCeoPrompt, type CeoAgent, type CeoReport } from './agent.js';
import { changedFiles, commitFiles, currentBranch, forbiddenPath, gitIn, patchOf, pushBranch, revert, saveProposal, sensitiveLines, switchFactoryOff, verify, type Changed } from './act.js';
import type { CeoConfig } from './config.js';
import { describeChanges, fetchStatus, observe, readLogSince, runMaterial } from './look.js';
import { appendLog, pendingRestart, readLog, readState, requestRestart, writeState, type CeoLogEntry, type ChangeOutcome } from './state.js';

export interface CeoDeps {
  config: CeoConfig;
  /** FACTORY_WORK_DIR: runs/, factory.log, ceo/, restart-requested. */
  workDir: string;
  /** The factory checkout the CEO works in (and may change). */
  checkout: string;
  /** The factory dashboard, e.g. http://127.0.0.1:4870. */
  dashboard: string;
  agent: CeoAgent;
  /** Environment for git and the checks. */
  env: Record<string, string>;
  /** Commands that must pass before a change is committed. Default tsc and vitest. */
  verifyCommands: string[][];
  log: (m: string) => void;
  now?: () => number;
}

export type CheckResult =
  | { kind: 'not-due' }
  | { kind: 'restart-pending' }
  | { kind: 'skipped' }
  | { kind: 'error'; error: string }
  | { kind: 'looked'; entry: CeoLogEntry };

const minutes = (ms: number) => `${Math.round(ms / 60_000)} min`;
const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/**
 * The CEO loop. `check()` is called often and is cheap: it calls the model only when a
 * look is due (the interval passed, or a job just finished) and something happened
 * since the last look. Everything risky around a change is done here, in code.
 */
export function createCeo(d: CeoDeps) {
  const now = () => (d.now ? d.now() : Date.now());
  const runsDir = join(d.workDir, 'runs');
  const logPath = join(d.workDir, 'factory.log');
  const git = gitIn(d.checkout, d.env);
  const statusUrl = `${d.dashboard}/api/status`;

  /** Why the CEO may not change code on this look, or null if it may. */
  async function noChangeReason(lastChangeAt: number | null, t: number): Promise<{ reason: string; outcome: ChangeOutcome } | null> {
    if (d.config.mode === 'observe') return { reason: 'CEO_MODE=observe: report only', outcome: 'held-observe' };
    if (lastChangeAt !== null && t - lastChangeAt < d.config.minChangeIntervalMs)
      return { reason: `it tried a change ${minutes(t - lastChangeAt)} ago, and allows one per ${minutes(d.config.minChangeIntervalMs)}`, outcome: 'held-rate-limit' };
    const branch = await currentBranch(git);
    if (!branch || branch === 'HEAD' || branch === 'main' || branch === 'master') return { reason: `the checkout is on "${branch || 'no branch'}", and the CEO never commits there`, outcome: 'held-observe' };
    const dirty = await changedFiles(git);
    if (dirty.length) return { reason: `the checkout has uncommitted changes that are not the CEO's (${dirty.slice(0, 3).map((f) => f.path).join(', ')})`, outcome: 'held-observe' };
    return null;
  }

  async function look(report: CeoReport, canChange: boolean, held: ChangeOutcome | null, t: number, entry: CeoLogEntry, state: ReturnType<typeof readState>, before: Set<string>): Promise<void> {
    let files: Changed[] = [];
    try {
      // Only what changed during the look: a teammate's uncommitted work is never touched.
      files = (await changedFiles(git)).filter((f) => !before.has(f.path));
    } catch (err) {
      entry.note = errorText(err);
    }
    entry.files = files.map((f) => f.path);
    const wantsChange = report.verdict === 'intervene' && (report.change !== null || files.length > 0);

    if (!canChange) {
      if (files.length) {
        // It had no edit tools, but anything it left behind goes.
        await revert(git, d.checkout, files);
        entry.outcome = 'reverted-unasked';
      } else if (wantsChange) entry.outcome = held;
      return;
    }
    if (files.length && report.verdict !== 'intervene') {
      await revert(git, d.checkout, files);
      entry.outcome = 'reverted-unasked';
      entry.note = `changed files without an "intervene" verdict: ${entry.files.join(', ')}`;
      return;
    }
    if (!wantsChange) return;
    if (!files.length) {
      entry.outcome = 'no-files';
      return;
    }
    // From here on it is an attempt, and counts against the rate limit.
    state.lastChangeAt = t;
    const change = report.change ?? { problem: report.summary, evidence: '', fix: '', files: entry.files };
    const forbidden = files.map((f) => forbiddenPath(f.path)).filter((x): x is string => x !== null);
    if (forbidden.length) {
      await revert(git, d.checkout, files);
      entry.outcome = 'reverted-forbidden';
      entry.note = `may never change: ${forbidden.join('; ')}`;
      d.log(`CEO change reverted: it touched ${forbidden.join('; ')}`);
      return;
    }
    const sensitive = await sensitiveLines(git, d.checkout, files);
    if (sensitive.length) {
      const file = saveProposal(d.workDir, t, `# ${change.problem}\n# Evidence: ${change.evidence}\n# Fix: ${change.fix}\n# Held because it changes safety lines:\n${sensitive.map((l) => `#   ${l}`).join('\n')}\n\n${await patchOf(git, files)}`);
      await revert(git, d.checkout, files);
      entry.outcome = 'held-sensitive';
      entry.note = `touches safety lines, so a person decides. Patch: ${file}`;
      d.log(`CEO change held for a person (safety lines): ${file}`);
      return;
    }
    const failed = await verify(d.checkout, d.verifyCommands, d.env, d.config.checksTimeoutMs);
    if (failed) {
      await revert(git, d.checkout, files);
      entry.outcome = 'reverted-checks';
      entry.note = failed;
      d.log(`CEO change reverted: the checks failed`);
      return;
    }
    const sha = await commitFiles(git, files, { problem: change.problem, evidence: change.evidence, fix: change.fix, author: d.config.author });
    entry.commit = sha;
    entry.outcome = 'committed';
    entry.pushError = await pushBranch(git, await currentBranch(git));
    // The factory runs this checkout, so it restarts on the new code even if the push failed.
    requestRestart(d.workDir, { at: t, by: 'ceo', reason: change.problem, commit: sha });
    entry.restartRequested = true;
    d.log(`CEO committed ${sha.slice(0, 7)}${entry.pushError ? ` (push failed: ${entry.pushError})` : ', pushed'}; restart requested`);
  }

  return {
    async check(signal: AbortSignal, force = false): Promise<CheckResult> {
      const t = now();
      const state = readState(d.workDir);
      const status = await fetchStatus(d.dashboard);
      // A restart is on its way; look at the new factory, not the old one.
      if (pendingRestart(d.workDir)) return { kind: 'restart-pending' };

      const newest = status?.finished[0]?.at ?? null;
      const jobJustFinished = newest !== null && newest !== state.lastFinishedAt && t - newest >= d.config.settleMs;
      const intervalDue = state.lastCheckAt === null || t - state.lastCheckAt >= d.config.intervalMs;
      if (!force && !jobJustFinished && !intervalDue) return { kind: 'not-due' };

      const seen = observe(status, runsDir, logPath);
      state.lastCheckAt = t;
      state.lastFinishedAt = newest;
      if (!force && seen.fingerprint === state.fingerprint && !state.recheck) {
        writeState(d.workDir, state);
        return { kind: 'skipped' };
      }

      const changes = seen.fingerprint === state.fingerprint ? [] : describeChanges(seen, state);
      const reason = await noChangeReason(state.lastChangeAt, t);
      const canChange = reason === null;
      const logSince = readLogSince(logPath, state.logOffset);
      const recentCommits = (await git(['log', '--oneline', '-8'])).stdout;
      const statusForPrompt = status ? { ...status, box: undefined, events: status.events.slice(-40) } : null;
      const prompt = buildCeoPrompt({
        checkout: d.checkout,
        runsDir,
        statusUrl,
        status: statusForPrompt,
        changes,
        runs: runMaterial(runsDir, seen.runs, state.seenRuns),
        logTail: logSince.text,
        history: readLog(d.workDir, 6),
        recentCommits,
        noChangeReason: reason?.reason ?? null,
      });

      const before = new Set((await changedFiles(git).catch(() => [])).map((f) => f.path));
      let report: CeoReport;
      try {
        report = await d.agent.look(prompt, { cwd: d.checkout, canEdit: canChange, runsDir, statusUrl, signal });
      } catch (err) {
        // Leave nothing half-done behind, and try again at the next interval.
        if (canChange) await revert(git, d.checkout, (await changedFiles(git).catch(() => [])).filter((f) => !before.has(f.path)));
        state.lastError = errorText(err);
        writeState(d.workDir, state);
        d.log(`CEO look failed: ${state.lastError}`);
        return { kind: 'error', error: state.lastError };
      }

      const entry: CeoLogEntry = {
        at: t,
        verdict: report.verdict,
        summary: report.summary,
        observations: report.observations,
        change: report.change,
        outcome: null,
        files: [],
        commit: null,
        pushError: null,
        restartRequested: false,
        switchedOff: null,
        note: reason && report.verdict === 'intervene' ? `could not change code: ${reason.reason}` : null,
        durationMs: 0,
      };
      try {
        await look(report, canChange, reason?.outcome ?? null, t, entry, state, before);
      } catch (err) {
        entry.note = `the change step failed: ${errorText(err)}`;
        await revert(git, d.checkout, (await changedFiles(git).catch(() => [])).filter((f) => !before.has(f.path))).catch(() => {});
      }

      // Off only, never on; and not in observe mode.
      if (report.switchOff && d.config.mode === 'act' && status?.on) {
        if (await switchFactoryOff(d.dashboard)) {
          entry.switchedOff = report.switchOff;
          d.log(`CEO switched the factory off: ${report.switchOff}`);
        } else entry.note = [entry.note, 'tried to switch the factory off, but the dashboard did not answer'].filter(Boolean).join('; ');
      }

      entry.durationMs = now() - t;
      appendLog(d.workDir, entry);
      state.lastLookAt = t;
      state.fingerprint = seen.fingerprint;
      state.logOffset = logSince.size;
      state.seenRuns = seen.runs.map((r) => r.signature);
      // "watch": look once more next time, even if nothing new happens. Not twice.
      state.recheck = report.verdict === 'watch' && changes.length > 0;
      state.lastError = null;
      writeState(d.workDir, state);
      d.log(`CEO: ${report.verdict}. ${report.summary}`);
      return { kind: 'looked', entry };
    },
  };
}
