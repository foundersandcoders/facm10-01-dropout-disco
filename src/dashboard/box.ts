import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { contextWindowFor } from '../status.js';

/**
 * Every Claude Code session on this box, not only the factory's: the whole team's agents
 * share this container. PID and elapsed time come from `ps`, the folder from /proc, and
 * the model and context from the newest transcript Claude Code keeps for that folder
 * (~/.claude/projects/<folder with every non-alphanumeric character as "-">/<session>.jsonl).
 */
export interface BoxSession {
  pid: number;
  cwd: string;
  elapsedMs: number;
  model: string | null;
  contextTokens: number | null;
  contextWindow: number;
  /** When its transcript was last written: a rough "last active". */
  lastActiveAt: number | null;
  /** The session's name and status, from ~/.claude/sessions/<pid>.json, when there is one. */
  name: string | null;
  status: string | null;
}

/** Claude Code's own record of a running session: ~/.claude/sessions/<pid>.json. */
function sessionRecord(home: string, pid: number): { sessionId?: string; name?: string; status?: string } | null {
  const file = join(home, '.claude', 'sessions', `${pid}.json`);
  if (!existsSync(file)) return null;
  try {
    const r = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>;
    const str = (k: string) => (typeof r[k] === 'string' ? (r[k] as string) : undefined);
    return { sessionId: str('sessionId'), name: str('name'), status: str('status') };
  } catch {
    return null;
  }
}

export const projectDirName = (cwd: string) => cwd.replace(/[^a-zA-Z0-9]/g, '-');

/** The last usage in the tail of a transcript, without reading the whole file. */
export function lastUsage(file: string, tailBytes = 512 * 1024): { model: string | null; contextTokens: number | null } {
  const size = statSync(file).size;
  const start = Math.max(0, size - tailBytes);
  const buf = Buffer.alloc(size - start);
  const fd = openSync(file, 'r');
  try {
    readSync(fd, buf, 0, buf.length, start);
  } finally {
    closeSync(fd);
  }
  const lines = buf.toString('utf8').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.includes('"usage"')) continue;
    try {
      const e = JSON.parse(line) as { type?: string; message?: { model?: string; usage?: Record<string, number> } };
      const u = e.type === 'assistant' ? e.message?.usage : undefined;
      if (!u) continue;
      return { model: e.message?.model ?? null, contextTokens: (u['input_tokens'] ?? 0) + (u['cache_read_input_tokens'] ?? 0) + (u['cache_creation_input_tokens'] ?? 0) };
    } catch {
      /* the first line of the tail is usually cut */
    }
  }
  return { model: null, contextTokens: null };
}

function newestTranscript(dir: string): string | null {
  if (!existsSync(dir)) return null;
  let best: { file: string; mtime: number } | null = null;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue;
    const file = join(dir, name);
    const mtime = statSync(file).mtimeMs;
    if (!best || mtime > best.mtime) best = { file, mtime };
  }
  return best?.file ?? null;
}

export function scanBox(o: { homes?: string[]; contextWindow?: number } = {}): BoxSession[] {
  const homes = o.homes ?? [homedir()];
  let ps = '';
  try {
    ps = execFileSync('ps', ['-eo', 'pid=,etimes=,comm='], { encoding: 'utf8' });
  } catch {
    return [];
  }
  const out: BoxSession[] = [];
  for (const line of ps.split('\n')) {
    const m = line.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!m || m[3] !== 'claude') continue;
    const pid = Number(m[1]);
    let cwd = '?';
    try {
      cwd = readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      /* another user's process */
    }
    const s: BoxSession = { pid, cwd, elapsedMs: Number(m[2]) * 1000, model: null, contextTokens: null, contextWindow: contextWindowFor(null, o.contextWindow), lastActiveAt: null, name: null, status: null };
    for (const home of homes) {
      if (cwd === '?') break;
      const dir = join(home, '.claude', 'projects', projectDirName(cwd));
      // Prefer the session's own transcript: several sessions can share one folder.
      const rec = sessionRecord(home, pid);
      if (rec) {
        s.name = rec.name ?? null;
        s.status = rec.status ?? null;
      }
      const own = rec?.sessionId ? join(dir, `${rec.sessionId}.jsonl`) : null;
      const file = own && existsSync(own) ? own : rec ? null : newestTranscript(dir);
      if (!file) {
        if (rec) break;
        continue;
      }
      try {
        const u = lastUsage(file);
        s.model = u.model;
        s.contextTokens = u.contextTokens;
        s.contextWindow = contextWindowFor(u.model, o.contextWindow);
        s.lastActiveAt = statSync(file).mtimeMs;
      } catch {
        /* unreadable transcript: show the process anyway */
      }
      break;
    }
    out.push(s);
  }
  return out.sort((a, b) => a.elapsedMs - b.elapsedMs);
}
