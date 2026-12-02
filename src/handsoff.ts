import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * What keeps the factory running without a person: a saved agent token, pid files, and
 * the marks a deliberate stop or a crash loop leaves for the watchdog.
 *
 * The container has no cron, systemd or root, so nothing survives a container restart;
 * after one, `npm run up` once from any shell brings everything back (the token is on disk).
 */

export interface Paths {
  tokenFile: string;
  supervisorPid: string;
  watchdogPid: string;
  /** A person stopped the factory on purpose (npm run down, Ctrl-C). The watchdog leaves it alone. */
  stoppedMark: string;
  /** The supervisor gave up after a crash loop. The watchdog leaves it alone until `npm run up`. */
  gaveUpMark: string;
}

export function paths(workDir: string): Paths {
  return {
    tokenFile: join(workDir, 'secrets', 'agent-token'),
    supervisorPid: join(workDir, 'supervisor.pid'),
    watchdogPid: join(workDir, 'watchdog.pid'),
    stoppedMark: join(workDir, 'stopped'),
    gaveUpMark: join(workDir, 'gave-up'),
  };
}

/**
 * Saves the shell's agent token on the first supervised start, so later starts from any
 * shell (the watchdog, the CEO, a teammate) can use it. Only this user can read the file.
 * The agents already get this token in their environment, so the file adds no new reach.
 * Returns the environment to use: the given one, with the saved token filled in if missing.
 */
export function syncAgentToken(p: Paths, env: Record<string, string | undefined>): Record<string, string | undefined> {
  const token = env['CLAUDE_CODE_OAUTH_TOKEN']?.trim();
  if (token) {
    const saved = existsSync(p.tokenFile) ? readFileSync(p.tokenFile, 'utf8').trim() : '';
    if (saved !== token) {
      mkdirSync(join(p.tokenFile, '..'), { recursive: true, mode: 0o700 });
      chmodSync(join(p.tokenFile, '..'), 0o700);
      writeFileSync(p.tokenFile, token + '\n', { mode: 0o600 });
      chmodSync(p.tokenFile, 0o600);
    }
    return env;
  }
  if (existsSync(p.tokenFile)) return { ...env, CLAUDE_CODE_OAUTH_TOKEN: readFileSync(p.tokenFile, 'utf8').trim() };
  return env;
}

export function writePid(file: string, pid = process.pid): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${pid}\n`);
}

export function readPid(file: string): number | null {
  if (!existsSync(file)) return null;
  const n = Number(readFileSync(file, 'utf8').trim());
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function alive(pid: number | null): boolean {
  if (pid === null) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function mark(file: string, why: string): void {
  mkdirSync(join(file, '..'), { recursive: true });
  writeFileSync(file, `${new Date().toISOString()} ${why}\n`);
}

export function clearMark(file: string): void {
  rmSync(file, { force: true });
}

export function tmuxHas(session: string): boolean {
  try {
    execFileSync('tmux', ['has-session', '-t', session], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Starts `command` in a detached tmux session, passing the agent token through. */
export function tmuxStart(session: string, cwd: string, command: string, env: Record<string, string | undefined>): void {
  if (tmuxHas(session)) execFileSync('tmux', ['kill-session', '-t', session], { stdio: 'ignore' });
  const token = env['CLAUDE_CODE_OAUTH_TOKEN'];
  const pass = token ? ['-e', `CLAUDE_CODE_OAUTH_TOKEN=${token}`] : [];
  execFileSync('tmux', ['new-session', '-d', '-s', session, '-c', cwd, ...pass, command], { stdio: 'ignore' });
}

export const SESSIONS = { factory: 'factory', watchdog: 'factory-watchdog' } as const;

/** What the watchdog should do this minute. Pure, so it can be tested. */
export function watchdogDecision(s: { supervisorAlive: boolean; stopped: boolean; gaveUp: boolean }): 'ok' | 'start' | 'leave-stopped' | 'leave-gave-up' {
  if (s.supervisorAlive) return 'ok';
  if (s.stopped) return 'leave-stopped';
  if (s.gaveUp) return 'leave-gave-up';
  return 'start';
}
