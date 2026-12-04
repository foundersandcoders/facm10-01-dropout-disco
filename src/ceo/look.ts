import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { StatusResponse } from '../dashboard/server.js';
import type { CeoState } from './state.js';

/**
 * What the CEO looks at, and the cheap check (no model) for whether anything happened
 * since its last look.
 */

export async function fetchStatus(base: string, timeoutMs = 5000): Promise<StatusResponse | null> {
  try {
    const r = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    return (await r.json()) as StatusResponse;
  } catch {
    return null;
  }
}

export interface RunFolder {
  dir: string;
  /** Reports and prompts (everything but transcripts), with sizes. */
  files: { name: string; size: number }[];
  transcripts: string[];
  /** Changes when a report is added or rewritten; transcripts growing do not count. */
  signature: string;
}

export function listRuns(runsDir: string): RunFolder[] {
  let dirs: string[];
  try {
    // Oldest first, by when the folder was made (names start with issue- or pr-, so they do not sort by time).
    const mtime = (n: string) => {
      try {
        return statSync(join(runsDir, n)).birthtimeMs || statSync(join(runsDir, n)).mtimeMs;
      } catch {
        return 0;
      }
    };
    dirs = readdirSync(runsDir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => ({ n: d.name, t: mtime(d.name) }))
      .sort((a, b) => a.t - b.t || a.n.localeCompare(b.n))
      .map((d) => d.n);
  } catch {
    return [];
  }
  return dirs.map((dir) => {
    let names: string[] = [];
    try {
      names = readdirSync(join(runsDir, dir)).sort();
    } catch {
      /* gone */
    }
    const transcripts = names.filter((n) => n.startsWith('transcript-'));
    const files = names
      .filter((n) => !n.startsWith('transcript-'))
      .map((name) => {
        try {
          return { name, size: statSync(join(runsDir, dir, name)).size };
        } catch {
          return { name, size: -1 };
        }
      });
    return { dir, files, transcripts, signature: `${dir}|${files.map((f) => `${f.name}:${f.size}`).join(',')}` };
  });
}

export function fileSize(path: string): number {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

/** factory.log from `offset` to the end, at most the last `maxChars`. A shorter file (rotated) is read from the start. */
export function readLogSince(path: string, offset: number, maxChars = 20_000): { text: string; size: number } {
  const size = fileSize(path);
  const from = offset > size ? 0 : offset;
  if (size <= from) return { text: '', size };
  const start = Math.max(from, size - maxChars);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(path, 'r');
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  let text = buf.toString('utf8');
  if (start > from) text = '…(earlier lines cut)\n' + text.slice(text.indexOf('\n') + 1);
  return { text, size };
}

export interface Observed {
  status: StatusResponse | null;
  runs: RunFolder[];
  logSize: number;
  fingerprint: string;
}

export function observe(status: StatusResponse | null, runsDir: string, logPath: string): Observed {
  const runs = listRuns(runsDir);
  const logSize = fileSize(logPath);
  const j = status?.job;
  const parts = {
    up: status !== null,
    on: status?.on ?? null,
    job: j ? `${j.kind}#${j.number}:${j.phase}:${j.round}` : null,
    finished: status?.finished.map((f) => `${f.at}:${f.outcome}`).slice(0, 5) ?? [],
    lastEvent: status?.events.at(-1)?.at ?? null,
    runs: runs.map((r) => r.signature),
    logSize,
  };
  return { status, runs, logSize, fingerprint: createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16) };
}

/** Plain lines saying what is new since the last look. */
export function describeChanges(o: Observed, s: CeoState): string[] {
  const out: string[] = [];
  const since = s.lastLookAt ?? 0;
  if (!o.status) out.push('The factory did not answer its status endpoint.');
  else {
    const fin = o.status.finished.filter((f) => f.at > since);
    for (const f of fin) out.push(`Finished: ${f.kind === 'pr' ? 'PR ' : 'issue '}#${f.number} "${f.title}": ${f.outcome} (${Math.round(f.durationMs / 60_000)} min)${f.url ? ` ${f.url}` : ''}`);
    if (o.status.job) out.push(`Working now: ${o.status.job.kind === 'pr' ? 'PR ' : 'issue '}#${o.status.job.number}, ${o.status.job.phase}, round ${o.status.job.round}, for ${Math.round((Date.now() - o.status.job.startedAt) / 60_000)} min.`);
    const ev = o.status.events.filter((e) => e.at > since);
    if (ev.length) out.push(`${ev.length} new event(s) on the dashboard.`);
    out.push(`The factory is ${o.status.on ? 'on' : 'off'}${o.status.blockers.length ? `, blocked: ${o.status.blockers.join('; ')}` : ''}.`);
  }
  const seen = new Set(s.seenRuns);
  const fresh = o.runs.filter((r) => !seen.has(r.signature));
  if (fresh.length) out.push(`New or updated run folders: ${fresh.map((r) => r.dir).join(', ')}.`);
  if (o.logSize !== s.logOffset) out.push(`factory.log ${o.logSize > s.logOffset ? `grew by ${o.logSize - s.logOffset} bytes` : 'was replaced'}.`);
  return out;
}

/** The new runs' reports, each cut to `perFile` characters, at most `total` overall. */
export function runMaterial(runsDir: string, runs: RunFolder[], seenRuns: string[], o: { perFile?: number; total?: number; maxRuns?: number } = {}) {
  const perFile = o.perFile ?? 5000;
  let budget = o.total ?? 80_000;
  const seen = new Set(seenRuns);
  const all = runs.filter((r) => !seen.has(r.signature));
  const fresh = all.slice(-(o.maxRuns ?? 8));
  const skipped = all.slice(0, all.length - fresh.length);
  const shown = fresh.map((r) => ({
    dir: join(runsDir, r.dir),
    transcripts: r.transcripts,
    files: r.files.flatMap((f) => {
      if (budget <= 0) return [{ name: f.name, text: '(not shown: material budget used up; read it yourself)' }];
      let text: string;
      try {
        const fd = openSync(join(runsDir, r.dir, f.name), 'r');
        const buf = Buffer.alloc(Math.min(Math.max(f.size, 0), perFile));
        try {
          readSync(fd, buf, 0, buf.length, 0);
        } finally {
          closeSync(fd);
        }
        text = buf.toString('utf8') + (f.size > perFile ? `\n…(cut; ${f.size} bytes in all)` : '');
      } catch {
        text = '(unreadable)';
      }
      budget -= text.length;
      return [{ name: f.name, text }];
    }),
  }));
  if (skipped.length) shown.unshift({ dir: `(${skipped.length} older new run folder(s) not shown: ${skipped.map((r) => r.dir).join(', ')})`, transcripts: [], files: [] });
  return shown;
}
