import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { childEnv, hasAgentCredentials } from '../build/proc.js';
import { loadConfig, loadDotEnv } from '../config.js';
import { createCeoAgent } from './agent.js';
import { DEFAULT_VERIFY } from './act.js';
import { loadCeoConfig } from './config.js';
import { createCeo } from './loop.js';
import { RESTART_EXIT_CODE } from './state.js';

/**
 * `npm run ceo`: the CEO loop, next to the factory. It polls the factory's status,
 * and when a look is due and something happened, it asks the CEO agent. With
 * `--once` it looks once (even if nothing is new) and exits.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const ceo = loadCeoConfig();
  const once = process.argv.includes('--once');
  if (!hasAgentCredentials()) throw new Error('the CEO has no credentials. Start it from a shell where `claude -p` works (CLAUDE_CODE_OAUTH_TOKEN), or set CODER_CLAUDE_CODE_OAUTH_TOKEN in .env.');

  const host = config.dashboardHost === '0.0.0.0' ? '127.0.0.1' : config.dashboardHost;
  const dashboard = `http://${host}:${config.dashboardPort}`;
  mkdirSync(join(config.workDir, 'ceo'), { recursive: true });
  // The real HOME, so `gh` (read-only) works; the factory's own variables are stripped.
  const env = childEnv();
  const log = (m: string) => console.log(`${new Date().toISOString()} [ceo] ${m}`);
  const loop = createCeo({
    config: ceo,
    workDir: config.workDir,
    checkout: process.cwd(),
    dashboard,
    agent: createCeoAgent({ env, timeoutMs: ceo.timeoutMs, model: ceo.model || undefined }),
    env,
    verifyCommands: DEFAULT_VERIFY,
    log,
  });

  const controller = new AbortController();
  let wake: () => void = () => {};
  const stop = () => {
    log('stopping');
    controller.abort();
    wake();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log(`watching ${dashboard} and ${config.workDir}, mode ${ceo.mode}, every ${Math.round(ceo.intervalMs / 60_000)} min (and after each job)`);
  while (!controller.signal.aborted) {
    const r = await loop.check(controller.signal, once).catch((err: unknown) => ({ kind: 'error' as const, error: err instanceof Error ? err.message : String(err) }));
    if (r.kind === 'skipped') log('nothing new since the last look; skipped');
    if (r.kind === 'error') log(`error: ${r.error}`);
    if (once) break;
    // Its own code may have changed with the commit: under the supervisor, start again.
    if (r.kind === 'looked' && r.entry.outcome === 'committed' && process.env['FACTORY_SUPERVISED'] === '1') {
      log('restarting on the new code');
      process.exit(RESTART_EXIT_CODE);
    }
    await new Promise<void>((res) => {
      const t = setTimeout(res, ceo.pollMs);
      wake = () => {
        clearTimeout(t);
        res();
      };
    });
  }
}

main().catch((err) => {
  console.error('[ceo] fatal:', err);
  process.exit(1);
});
