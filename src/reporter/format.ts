import type { BuildRow, DecisionHistoryRow, DecisionRow } from '../db/index.js';

/** Pure message formatting, in the style of FACTORY.md section 7. */

const MAX_FAILURES_SHOWN = 3;
const MAX_FAILURE_CHARS = 120;

function stripEnd(s: string): string {
  return s.trim().replace(/[.\s]+$/, '');
}

function shorten(s: string, max: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length <= max ? one : `${one.slice(0, max - 1).trimEnd()}…`;
}

/** "Alex", "Alex and Jo", "Alex, Jo and Mina". */
export function joinNames(names: string[]): string {
  if (names.length <= 1) return names[0] ?? '';
  return `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

/** `D7: Guest mode or login? Going with guest unless told otherwise.` */
export function formatDecisionLine(d: DecisionRow): string {
  const question = d.question.trim();
  const q = /[?.!]$/.test(question) ? question : `${question}?`;
  if (d.status === 'confirmed') return `${d.id}: ${q} Confirmed: ${stripEnd(d.chosen)}.`;
  return `${d.id}: ${q} Going with ${stripEnd(d.chosen)} unless told otherwise.`;
}

/** Several decisions from one batch: one message, one line each. */
export function formatDecisions(decisions: DecisionRow[]): string {
  return decisions.map(formatDecisionLine).join('\n');
}

/** `Alex and Jo disagree on D9 (ticked items: bottom vs disappear). Which one? Keeping current behaviour for now.` */
export function formatConflict(d: DecisionRow, parties: string[]): string {
  const topic = d.question.trim().replace(/[?.!\s]+$/, '');
  const detail = d.options.length > 0 ? `${topic}: ${d.options.join(' vs ')}` : topic;
  const who =
    parties.length >= 2 ? `${joinNames(parties)} disagree on ${d.id}` : `There is a disagreement on ${d.id}`;
  return `${who} (${detail}). Which one? Keeping current behaviour for now.`;
}

/**
 * Acknowledges what happened to a decision, given the history rows not yet acknowledged.
 * A confirm or correction wins over a concern in the same batch. Returns null when there
 * is nothing worth saying (raised and contested have their own announcements).
 */
export function formatDecisionUpdate(d: DecisionRow, fresh: DecisionHistoryRow[]): string | null {
  const change = [...fresh].reverse().find((h) => h.action === 'confirmed' || h.action === 'corrected');
  if (change) {
    const who = d.decidedBy ?? change.actor;
    const verb = change.action === 'confirmed' ? 'confirmed' : 'is now';
    return `${d.id} ${verb}: ${stripEnd(d.chosen)} (${who}).`;
  }
  const concerns = fresh.filter((h) => h.action === 'concern');
  if (concerns.length > 0) {
    const who = joinNames([...new Set(concerns.map((h) => h.actor))]);
    return `Noted ${who}'s concern about ${d.id}. Keeping ${stripEnd(d.chosen)} unless someone says to change it.`;
  }
  return null;
}

/** `Score 9/10` from the build's report; a percentage when there are no scenario results. */
export function formatScore(build: BuildRow | undefined, score: number | null): string | null {
  const results = build?.report?.results;
  if (results && results.length > 0) {
    return `Score ${results.filter((r) => r.pass).length}/${results.length}`;
  }
  const value = score ?? build?.score ?? null;
  if (value === null) return null;
  const pct = `Score ${Math.round(value * 100)}%`;
  return build?.report && build.report.results.length === 0 ? `${pct} (smoke check only, no scenarios yet)` : pct;
}

/** `Build 12 is live: <url>. Score 9/10. Changed: <spec commit summary>.` */
export function formatBuildPassed(e: {
  buildId: number;
  score: number | null;
  previewUrl: string | null;
  summary: string;
  build: BuildRow | undefined;
}): string {
  const url = e.previewUrl ?? e.build?.previewUrl ?? null;
  const parts = [url ? `Build ${e.buildId} is live: ${url}.` : `Build ${e.buildId} passed.`];
  const score = formatScore(e.build, e.score);
  if (score) parts.push(`${score}.`);
  const summary = stripEnd(e.summary);
  if (summary) parts.push(`Changed: ${summary}.`);
  return parts.join(' ');
}

/** `Build 12 failed after 3 rounds. Stuck on: <observed failures, short>.` */
export function formatBuildFailed(e: { buildId: number; failures: string[]; build: BuildRow | undefined }): string {
  const rounds = e.build?.round ?? 0;
  const head =
    rounds >= 1
      ? `Build ${e.buildId} failed after ${rounds} round${rounds === 1 ? '' : 's'}.`
      : `Build ${e.buildId} failed.`;
  const failures = e.failures.map((f) => stripEnd(shorten(f, MAX_FAILURE_CHARS))).filter(Boolean);
  let stuck: string;
  if (failures.length > 0) {
    stuck = failures.slice(0, MAX_FAILURES_SHOWN).join('; ');
    if (failures.length > MAX_FAILURES_SHOWN) stuck += `; +${failures.length - MAX_FAILURES_SHOWN} more`;
  } else if (e.build?.report && !e.build.report.smokeOk) {
    stuck = 'the app does not build or load cleanly';
  } else {
    stuck = 'no details from the validator';
  }
  return `${head} Stuck on: ${stuck}.`;
}
