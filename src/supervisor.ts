import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import { RESTART_EXIT_CODE } from './ceo/state.js';

/**
 * Runs the factory (and the CEO) and starts them again when they exit with
 * RESTART_EXIT_CODE (a restart request) or crash (non-zero exit). Exit 0 is a deliberate stop. After more than MAX_CRASHES crashes in
 * CRASH_WINDOW_MS it gives up. Ctrl-C / SIGTERM stops everything for good. The children inherit this
 * process's environment, so the shell's CLAUDE_CODE_OAUTH_TOKEN carries over.
 */

export interface ChildSpec {
  name: string;
  cmd: string;
  args: string[];
  /** Output is also appended here. */
  logFile?: string;
}

export interface SuperviseOptions {
  cwd: string;
  env: Record<string, string | undefined>;
  factory: ChildSpec;
  ceo?: ChildSpec;
  /** Pause before a restart, in ms. */
  restartDelayMs?: number;
  /** Pauses after the 1st, 2nd, 3rd… crash in the window. */
  crashDelaysMs?: number[];
  /** Called when the supervisor gives up after a crash loop. */
  onGiveUp?: (why: string) => void;
  print?: (line: string) => void;
}

export interface Supervisor {
  /** Resolves with the factory's last exit code once everything has stopped. */
  done: Promise<number>;
  stop(): void;
  restarts: { factory: number; ceo: number };
}

export const CRASH_DELAYS_MS = [5_000, 30_000, 120_000, 300_000];
export const CRASH_WINDOW_MS = 30 * 60_000;
export const MAX_CRASHES = 5;

export function supervise(o: SuperviseOptions): Supervisor {
  const print = o.print ?? ((l: string) => process.stdout.write(l));
  const env = { ...o.env, FACTORY_SUPERVISED: '1' };
  const running = new Map<string, ChildProcess>();
  const restarts = { factory: 0, ceo: 0 };
  const crashes: Record<'factory' | 'ceo', number[]> = { factory: [], ceo: [] };
  let stopping = false;
  let finish: (code: number) => void = () => {};
  const done = new Promise<number>((r) => (finish = r));
  let factoryCode = 0;
  const say = (m: string) => print(`${new Date().toISOString()} [supervisor] ${m}\n`);

  const maybeDone = () => {
    if (stopping && running.size === 0) finish(factoryCode);
  };

  function start(spec: ChildSpec, role: 'factory' | 'ceo') {
    let log: WriteStream | null = null;
    if (spec.logFile) {
      mkdirSync(dirname(spec.logFile), { recursive: true });
      log = createWriteStream(spec.logFile, { flags: 'a' });
    }
    const child = spawn(spec.cmd, spec.args, { cwd: o.cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    running.set(role, child);
    const out = (c: Buffer) => {
      print(c.toString('utf8'));
      log?.write(c);
    };
    child.stdout?.on('data', out);
    child.stderr?.on('data', out);
    child.on('error', (err) => say(`${spec.name} could not start: ${err.message}`));
    child.on('close', (code, signal) => {
      running.delete(role);
      log?.end();
      const c = code ?? (signal ? 128 : 1);
      if (stopping) return maybeDone();
      if (c === RESTART_EXIT_CODE) {
        restarts[role]++;
        say(`${spec.name} asked for a restart; starting it again`);
        setTimeout(() => (stopping ? maybeDone() : start(spec, role)), o.restartDelayMs ?? 2000);
        return;
      }
      if (c === 0) {
        // A clean exit is a deliberate stop.
        say(`${spec.name} stopped (exit 0); stopping everything`);
        stopAll();
        return;
      }
      // A crash: start it again after a pause that grows with each recent crash. Too many
      // crashes in a row means something is really wrong; then give up and say so.
      const now = Date.now();
      const recent = (crashes[role] = crashes[role].filter((t) => now - t < CRASH_WINDOW_MS));
      recent.push(now);
      if (recent.length > MAX_CRASHES) {
        say(`${spec.name} crashed ${recent.length} times in ${CRASH_WINDOW_MS / 60_000} min (last exit ${c}); giving up`);
        o.onGiveUp?.(`${spec.name} crashed ${recent.length} times in ${CRASH_WINDOW_MS / 60_000} min, last exit ${c}`);
        factoryCode = c;
        stopAll();
        return;
      }
      const delays = o.crashDelaysMs ?? CRASH_DELAYS_MS;
      const wait = delays[Math.min(recent.length - 1, delays.length - 1)]!;
      say(`${spec.name} crashed (exit ${c}); starting it again in ${Math.round(wait / 1000)}s`);
      setTimeout(() => (stopping ? maybeDone() : start(spec, role)), wait);
    });
  }

  function stopAll() {
    stopping = true;
    for (const c of running.values()) c.kill('SIGTERM');
    maybeDone();
  }

  start(o.factory, 'factory');
  if (o.ceo) start(o.ceo, 'ceo');
  return { done, stop: stopAll, restarts };
}
