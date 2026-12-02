import { spawn, type ChildProcess } from 'node:child_process';
import { createWriteStream, mkdirSync, type WriteStream } from 'node:fs';
import { dirname } from 'node:path';
import { RESTART_EXIT_CODE } from './ceo/state.js';

/**
 * Runs the factory (and the CEO) and starts them again when they exit with
 * RESTART_EXIT_CODE, which they do only for a restart request. Any other exit of the
 * factory, or Ctrl-C / SIGTERM, stops everything for good. The children inherit this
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
  print?: (line: string) => void;
}

export interface Supervisor {
  /** Resolves with the factory's last exit code once everything has stopped. */
  done: Promise<number>;
  stop(): void;
  restarts: { factory: number; ceo: number };
}

export function supervise(o: SuperviseOptions): Supervisor {
  const print = o.print ?? ((l: string) => process.stdout.write(l));
  const env = { ...o.env, FACTORY_SUPERVISED: '1' };
  const running = new Map<string, ChildProcess>();
  const restarts = { factory: 0, ceo: 0 };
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
      if (role === 'ceo') {
        say(`${spec.name} stopped (exit ${c}); the factory keeps running without it`);
        return;
      }
      say(`${spec.name} stopped (exit ${c}); stopping everything`);
      factoryCode = c;
      stopAll();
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
