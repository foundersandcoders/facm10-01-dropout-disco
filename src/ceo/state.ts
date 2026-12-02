import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * The CEO's files in the factory's work dir, and the restart request the factory
 * honours between jobs. Small and import-free, so the factory and its dashboard can
 * read them without loading the CEO.
 *
 *   <workDir>/ceo/state.json     what the CEO saw at its last look (to skip when nothing is new)
 *   <workDir>/ceo/log.jsonl      one line per look that called the model
 *   <workDir>/ceo/proposals/     patches the CEO was not allowed to commit itself
 *   <workDir>/restart-requested  present while a restart is pending
 */

export type Verdict = 'healthy' | 'watch' | 'intervene';

export interface Observation {
  severity: 'minor' | 'major';
  what: string;
  evidence: string;
}

export interface ProposedChange {
  problem: string;
  evidence: string;
  fix: string;
  files: string[];
}

/** What happened to the CEO's change, if it made one. */
export type ChangeOutcome =
  | 'committed' // tests green, committed, pushed (or push failed, see pushError), restart requested
  | 'reverted-checks' // tsc or vitest failed; files reverted
  | 'reverted-forbidden' // touched a path the CEO may never change; files reverted
  | 'held-sensitive' // touched a safety line; saved as a proposal for a person, files reverted
  | 'held-rate-limit' // wanted to change something, but changed code too recently
  | 'held-observe' // CEO_MODE=observe, or the checkout was not clean
  | 'reverted-unasked' // edited files without an "intervene" verdict
  | 'no-files'; // "intervene" but nothing changed on disk

export interface CeoLogEntry {
  at: number;
  verdict: Verdict;
  summary: string;
  observations: Observation[];
  change: ProposedChange | null;
  outcome: ChangeOutcome | null;
  /** Files the CEO actually changed. */
  files: string[];
  commit: string | null;
  pushError: string | null;
  restartRequested: boolean;
  /** Why the CEO switched the factory off, when it did. */
  switchedOff: string | null;
  /** Detail: failing check output, the forbidden path, the proposal file. */
  note: string | null;
  durationMs: number;
}

export interface CeoState {
  /** Last time the CEO checked whether anything happened (model call or not). */
  lastCheckAt: number | null;
  /** Last time it called the model. */
  lastLookAt: number | null;
  /** Fingerprint of what it saw at its last look. */
  fingerprint: string | null;
  /** factory.log size at the last look: the next look gets only the lines after it. */
  logOffset: number;
  /** Run folders it has already been shown. */
  seenRuns: string[];
  /** The newest finished job it has looked at (`finished[0].at`). */
  lastFinishedAt: number | null;
  /** Last attempt to change code, successful or not. */
  lastChangeAt: number | null;
  /** The last verdict was "watch": look once more next time even if nothing is new. */
  recheck: boolean;
  /** An error that stopped the last look (the model run failed, say). */
  lastError: string | null;
}

export const EMPTY_STATE: CeoState = { lastCheckAt: null, lastLookAt: null, fingerprint: null, logOffset: 0, seenRuns: [], lastFinishedAt: null, lastChangeAt: null, recheck: false, lastError: null };

export const ceoDir = (workDir: string) => join(workDir, 'ceo');
export const restartFile = (workDir: string) => join(workDir, 'restart-requested');

export function readState(workDir: string): CeoState {
  try {
    return { ...EMPTY_STATE, ...(JSON.parse(readFileSync(join(ceoDir(workDir), 'state.json'), 'utf8')) as Partial<CeoState>) };
  } catch {
    return { ...EMPTY_STATE };
  }
}

export function writeState(workDir: string, s: CeoState): void {
  mkdirSync(ceoDir(workDir), { recursive: true });
  writeFileSync(join(ceoDir(workDir), 'state.json'), JSON.stringify(s, null, 2) + '\n');
}

export function appendLog(workDir: string, e: CeoLogEntry): void {
  mkdirSync(ceoDir(workDir), { recursive: true });
  appendFileSync(join(ceoDir(workDir), 'log.jsonl'), JSON.stringify(e) + '\n');
}

/** The last `n` log entries, oldest first. Broken lines are skipped. */
export function readLog(workDir: string, n = 20): CeoLogEntry[] {
  let text: string;
  try {
    text = readFileSync(join(ceoDir(workDir), 'log.jsonl'), 'utf8');
  } catch {
    return [];
  }
  const out: CeoLogEntry[] = [];
  for (const line of text.trim().split('\n').slice(-n)) {
    try {
      out.push(JSON.parse(line) as CeoLogEntry);
    } catch {
      /* skip */
    }
  }
  return out;
}

// ---------- restart request ----------

export interface RestartRequest {
  at: number;
  by: string;
  reason: string;
  commit: string | null;
}

export function requestRestart(workDir: string, r: RestartRequest): void {
  mkdirSync(dirname(restartFile(workDir)), { recursive: true });
  writeFileSync(restartFile(workDir), JSON.stringify(r) + '\n');
}

export function pendingRestart(workDir: string): RestartRequest | null {
  const f = restartFile(workDir);
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, 'utf8')) as RestartRequest;
  } catch {
    return { at: 0, by: 'unknown', reason: 'restart-requested file present', commit: null };
  }
}

/** Removes the request and returns it, or null if there was none. */
export function takeRestart(workDir: string): RestartRequest | null {
  const r = pendingRestart(workDir);
  if (r) rmSync(restartFile(workDir), { force: true });
  return r;
}

/** Exit code that tells the supervisor "start me again". 75 is EX_TEMPFAIL. */
export const RESTART_EXIT_CODE = 75;

// ---------- what the dashboards show ----------

export interface CeoView {
  lastCheckAt: number | null;
  lastLookAt: number | null;
  verdict: Verdict | null;
  summary: string;
  majors: number;
  /** The newest entry that changed or tried to change code. */
  lastChange: { at: number; problem: string; outcome: ChangeOutcome; commit: string | null } | null;
  switchedOff: { at: number; reason: string } | null;
  restartPending: RestartRequest | null;
  lastError: string | null;
}

/** Null when the CEO has never run. */
export function readCeoView(workDir: string): CeoView | null {
  const state = readState(workDir);
  const log = readLog(workDir, 50);
  const restart = pendingRestart(workDir);
  if (state.lastCheckAt === null && log.length === 0 && !restart) return null;
  const last = log.at(-1) ?? null;
  const change = [...log].reverse().find((e) => e.outcome && e.outcome !== 'no-files' && e.change);
  const off = [...log].reverse().find((e) => e.switchedOff);
  return {
    lastCheckAt: state.lastCheckAt,
    lastLookAt: last?.at ?? state.lastLookAt,
    verdict: last?.verdict ?? null,
    summary: last?.summary ?? '',
    majors: last ? last.observations.filter((o) => o.severity === 'major').length : 0,
    lastChange: change ? { at: change.at, problem: change.change!.problem, outcome: change.outcome!, commit: change.commit } : null,
    switchedOff: off ? { at: off.at, reason: off.switchedOff! } : null,
    restartPending: restart,
    lastError: state.lastError,
  };
}

/**
 * Called by the factory between ticks. Takes the restart request only when no job is
 * running and a supervisor is there to start the factory again; otherwise it stays
 * pending. Returns the request it took, or null.
 */
export function takeRestartIfIdle(workDir: string, o: { jobRunning: boolean; supervised: boolean }): RestartRequest | null {
  if (o.jobRunning || !o.supervised) return null;
  return takeRestart(workDir);
}
