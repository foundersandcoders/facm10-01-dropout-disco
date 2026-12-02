import type { CeoView, ChangeOutcome, Verdict } from './state.js';

/** The CEO section of the terminal dashboard (scripts/watch.ts). Plain functions, so tests can read it. */

export interface Paint {
  green: (s: string) => string;
  yellow: (s: string) => string;
  red: (s: string) => string;
  dim: (s: string) => string;
  bold: (s: string) => string;
}

export const OUTCOME_LABEL: Record<ChangeOutcome, string> = {
  committed: 'committed',
  'reverted-checks': 'reverted (checks failed)',
  'reverted-forbidden': 'reverted (forbidden file)',
  'held-sensitive': 'held for a person (safety lines)',
  'held-rate-limit': 'held (one change per hour)',
  'held-observe': 'proposed only',
  'reverted-unasked': 'reverted (not asked for)',
  'no-files': 'no files changed',
};

export function verdictPaint(v: Verdict | null, p: Paint): (s: string) => string {
  return v === 'healthy' ? p.green : v === 'watch' ? p.yellow : v === 'intervene' ? p.red : p.dim;
}

const ago = (now: number, t: number) => {
  const m = Math.max(0, Math.round((now - t) / 60_000));
  return m < 1 ? 'just now' : m < 60 ? `${m}m ago` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, '0')}m ago`;
};

export function ceoLines(c: CeoView | null | undefined, now: number, p: Paint): string[] {
  if (!c) return [p.dim('The CEO has not looked yet. Start it with the factory: npm run supervise (or npm run ceo on its own).')];
  const out: string[] = [];
  const paint = verdictPaint(c.verdict, p);
  const when = [c.lastLookAt ? `last look ${ago(now, c.lastLookAt)}` : 'no look yet', c.lastCheckAt ? `checked ${ago(now, c.lastCheckAt)}` : ''].filter(Boolean).join(' · ');
  out.push(`${paint(`● ${(c.verdict ?? 'no verdict').toUpperCase()}`)}  ${p.dim(when)}${c.majors ? '  ' + p.red(`${c.majors} major`) : ''}`);
  if (c.summary) out.push(c.summary);
  if (c.restartPending) out.push(p.yellow(`↻ Restart pending (when idle): ${c.restartPending.reason}${c.restartPending.commit ? ` · ${c.restartPending.commit.slice(0, 7)}` : ''}`));
  if (c.lastChange) {
    const ok = c.lastChange.outcome === 'committed';
    out.push(`${p.dim('Last change')} ${p.dim(ago(now, c.lastChange.at))} ${(ok ? p.green : p.yellow)(OUTCOME_LABEL[c.lastChange.outcome])}${c.lastChange.commit ? ' ' + p.bold(c.lastChange.commit.slice(0, 7)) : ''} ${c.lastChange.problem}`);
  }
  if (c.switchedOff) out.push(p.red(`Switched the factory off ${ago(now, c.switchedOff.at)}: ${c.switchedOff.reason}`));
  if (c.lastError) out.push(p.red(`Last look failed: ${c.lastError}`));
  return out;
}
