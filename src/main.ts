import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGitHubIssues } from '../connectors/github/index.js';
import { runChecks } from './build/checks.js';
import { createClaudeCoder } from './build/coder.js';
import { hasAgentCredentials, productEnv, run } from './build/proc.js';
import { createValidator, ensureValidatorBrowser } from './build/validator.js';
import { pendingRestart, RESTART_EXIT_CODE, takeRestartIfIdle } from './ceo/state.js';
import { loadConfig, loadDotEnv } from './config.js';
import { startDashboard } from './dashboard/server.js';
import { createFixer } from './review/fixer.js';
import { createReviewer } from './review/reviewer.js';
import { createRunner } from './runner.js';
import { FactoryStatus } from './status.js';
import { createWorkspace } from './workspace.js';

/**
 * `npm start`: the dashboard plus the poll loop, forever. The factory starts off; turn
 * it on from the dashboard. `npm run once`: one tick, even when off, then exit.
 */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const once = process.argv.includes('--once');

  const blockers: string[] = [];
  if (!hasAgentCredentials()) {
    blockers.push('the agents have no credentials. Start the factory from a shell where `claude -p` works (it passes CLAUDE_CODE_OAUTH_TOKEN on), or set CODER_CLAUDE_CODE_OAUTH_TOKEN or CODER_ANTHROPIC_API_KEY in .env.');
  }
  const warnings = config.sandbox === 'off' ? ['Running without the OS sandbox (CODER_SANDBOX=off). See FACTORY.md "Safety".'] : [];
  const status = new FactoryStatus({ repo: config.repo, stateFile: join(config.workDir, 'state.json'), onlyIssues: config.onlyIssues, blockers, warnings, contextWindow: config.contextWindow });
  const log = (m: string) => {
    console.log(`${new Date().toISOString()} ${m}`);
    status.event(m);
  };

  const agentHome = join(config.workDir, 'agent-home');
  mkdirSync(agentHome, { recursive: true });
  const env = productEnv({ nodeBin: config.productNodeBin, home: agentHome });

  if (config.sandbox === 'required') {
    // The sandbox needs user namespaces. Fail here rather than on every issue.
    const probe = await run('unshare', ['-Ur', 'true'], { cwd: agentHome, env, timeoutMs: 10_000 });
    if (probe.code !== 0) throw new Error('CODER_SANDBOX=required, but this box blocks user namespaces, so the sandbox cannot start. See FACTORY.md "Safety".');
  }

  console.log('installing the validator browser if needed…');
  await ensureValidatorBrowser(env, agentHome);

  const github = createGitHubIssues({ repo: config.repo });
  await github.ensureLabels();
  const checks = (dir: string, signal: AbortSignal) => runChecks(dir, signal, { env, timeoutMs: config.checksTimeoutMs });
  const runner = createRunner({
    github,
    workspace: createWorkspace({ repo: config.repo, dir: join(config.workDir, config.repo.split('/')[1]!) }),
    runsDir: join(config.workDir, 'runs'),
    log,
    status,
    loop: {
      maxRounds: config.maxRounds,
      coder: createClaudeCoder({ sandbox: config.sandbox, env, timeoutMs: config.coderTimeoutMs, model: config.coderModel || undefined, watch: () => status.watchAgent('coder') }),
      checks,
      validator: createValidator({ env, outputDir: join(config.workDir, 'validator-output'), timeoutMs: config.validatorTimeoutMs, model: config.validatorModel || undefined, watch: () => status.watchAgent('validator') }),
      log,
    },
    review: {
      maxFixRounds: config.maxFixRounds,
      checks,
      reviewer: createReviewer({ env, timeoutMs: config.reviewerTimeoutMs, model: config.reviewerModel || undefined, watch: () => status.watchAgent('reviewer') }),
      fixer: createFixer({ sandbox: config.sandbox, env, timeoutMs: config.fixerTimeoutMs, model: config.fixerModel || undefined, watch: () => status.watchAgent('fixer') }),
    },
  });

  const controller = new AbortController();
  let wake: () => void = () => {};
  status.onSwitch(() => wake());
  const stop = () => {
    log('stopping');
    controller.abort();
    wake();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const dashboard = once ? null : await startDashboard(status, { host: config.dashboardHost, port: config.dashboardPort, agentHome, contextWindow: config.contextWindow, workDir: config.workDir });
  // Under scripts/supervise.ts a restart request (from the CEO) is honoured between jobs.
  const supervised = process.env['FACTORY_SUPERVISED'] === '1';
  let restartNoted = false;
  let exitCode = 0;
  log(`factory on ${config.repo}, sandbox ${config.sandbox}${config.onlyIssues ? `, only issues ${config.onlyIssues.join(', ')}` : ''}, ${status.isOn() ? 'ON' : 'off'}`);
  if (dashboard) log(`dashboard: ${dashboard.url}`);

  while (!controller.signal.aborted) {
    if (!once) {
      // Between ticks no job is running, so this is the safe moment to restart.
      const restart = takeRestartIfIdle(config.workDir, { jobRunning: status.snapshot().job !== null, supervised });
      if (restart) {
        log(`restarting for new code${restart.commit ? ` ${restart.commit.slice(0, 7)}` : ''} (asked by ${restart.by}: ${restart.reason.slice(0, 160)})`);
        exitCode = RESTART_EXIT_CODE;
        break;
      }
      if (!supervised && !restartNoted && pendingRestart(config.workDir)) {
        restartNoted = true;
        log('a restart was requested, but the factory is not running under scripts/supervise.ts: restart it yourself');
      }
    }
    let worked: string | null = null;
    try {
      worked = await runner.tick(controller.signal, once);
    } catch (err) {
      log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (once) break;
    // Straight on to the next job after finishing one; otherwise wait, or wake when switched on.
    if (worked === null) {
      await new Promise<void>((r) => {
        const t = setTimeout(r, config.pollMs);
        wake = () => {
          clearTimeout(t);
          r();
        };
      });
    }
  }
  await dashboard?.close();
  if (exitCode) process.exit(exitCode);
}

main().catch((err) => {
  console.error('[main] fatal:', err);
  process.exit(1);
});
