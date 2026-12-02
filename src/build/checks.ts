import { createServer } from 'node:net';
import { run, tail } from './proc.js';

/**
 * Picnic's own checks, in the order CODING_STANDARDS.md gives (fast and deterministic
 * first). These are the same commands its CI runs on a pull request.
 */
export const PRODUCT_CHECKS: { name: string; cmd: string[] }[] = [
  { name: 'pnpm install --frozen-lockfile', cmd: ['pnpm', 'install', '--frozen-lockfile'] },
  { name: 'pnpm check', cmd: ['pnpm', 'check'] },
  { name: 'install WebKit', cmd: ['pnpm', '--filter', '@picnic/web', 'exec', 'playwright', 'install', 'webkit'] },
  { name: 'pnpm test:e2e', cmd: ['pnpm', 'test:e2e'] },
];

/** Picnic's Playwright config serves the build on this fixed port. */
export const E2E_PORT = 4173;

export interface CheckResult {
  name: string;
  ok: boolean;
  /** Tail of the output when it failed. Safe to show the coder: it is the product's own output. */
  output: string;
}

export interface ChecksOutcome {
  ok: boolean;
  results: CheckResult[];
}

/** A problem with this box, not with the code. The loop must not blame the coder for it. */
export class InfraError extends Error {}

export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

export interface ChecksOptions {
  env: Record<string, string>;
  timeoutMs: number;
  /** Swappable for tests. */
  runCmd?: typeof run;
  isPortFree?: (port: number) => Promise<boolean>;
}

/** Runs the checks in order and stops at the first failure. */
export async function runChecks(repoDir: string, signal: AbortSignal, o: ChecksOptions): Promise<ChecksOutcome> {
  const runCmd = o.runCmd ?? run;
  const isPortFree = o.isPortFree ?? portFree;
  const results: CheckResult[] = [];
  for (const check of PRODUCT_CHECKS) {
    if (check.name === 'pnpm test:e2e' && !(await isPortFree(E2E_PORT))) {
      throw new InfraError(`port ${E2E_PORT} is in use by another process on this box; picnic's e2e test needs it`);
    }
    const r = await runCmd(check.cmd[0]!, check.cmd.slice(1), { cwd: repoDir, env: o.env, timeoutMs: o.timeoutMs, signal });
    if (r.aborted) throw new Error('checks aborted');
    const ok = r.code === 0 && !r.timedOut;
    const output = ok ? '' : r.timedOut ? `timed out after ${Math.round(o.timeoutMs / 60_000)} min` : tail(`${r.stdout}\n${r.stderr}`, 3000);
    results.push({ name: check.name, ok, output });
    if (!ok) return { ok: false, results };
  }
  return { ok: true, results };
}
