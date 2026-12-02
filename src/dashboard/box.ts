import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readlinkSync, readSync, statSync } from 'node:fs';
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
    const s: BoxSession = { pid, cwd, elapsedMs: Number(m[2]) * 1000, model: null, contextTokens: null, contextWindow: contextWindowFor(null, o.contextWindow), lastActiveAt: null };
    for (const home of homes) {
      const file = cwd === '?' ? null : newestTranscript(join(home, '.claude', 'projects', projectDirName(cwd)));
      if (!file) continue;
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
