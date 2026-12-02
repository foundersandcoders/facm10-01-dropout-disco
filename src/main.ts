import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createGitHubIssues } from '../connectors/github/index.js';
import { runChecks } from './build/checks.js';
import { createClaudeCoder } from './build/coder.js';
import { productEnv, run } from './build/proc.js';
import { createValidator } from './build/validator.js';
import { loadConfig, loadDotEnv } from './config.js';
import { createFixer } from './review/fixer.js';
import { createReviewer } from './review/reviewer.js';
import { createRunner } from './runner.js';
import { createWorkspace } from './workspace.js';

/** `npm start` runs forever; `npm start -- --once` does one pass and exits (for trying it out). */
async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  const once = process.argv.includes('--once');
  const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

  const agentHome = join(config.workDir, 'agent-home');
  mkdirSync(agentHome, { recursive: true });
  const env = productEnv({ nodeBin: config.productNodeBin, home: agentHome });

  if (config.sandbox === 'required') {
    // The sandbox needs user namespaces. Fail here rather than on every issue.
    const probe = await run('unshare', ['-Ur', 'true'], { cwd: agentHome, env, timeoutMs: 10_000 });
    if (probe.code !== 0) throw new Error('CODER_SANDBOX=required, but this box blocks user namespaces, so the sandbox cannot start. See FACTORY.md "Safety".');
  }

  const github = createGitHubIssues({ repo: config.repo });
  await github.ensureLabels();
  const checks = (dir: string, signal: AbortSignal) => runChecks(dir, signal, { env, timeoutMs: config.checksTimeoutMs });
  const runner = createRunner({
    github,
    workspace: createWorkspace({ repo: config.repo, dir: join(config.workDir, config.repo.split('/')[1]!) }),
    runsDir: join(config.workDir, 'runs'),
    log,
    loop: {
      maxRounds: config.maxRounds,
      coder: createClaudeCoder({ sandbox: config.sandbox, env, timeoutMs: config.coderTimeoutMs, model: config.coderModel || undefined }),
      checks,
      validator: createValidator({ env, timeoutMs: config.validatorTimeoutMs, model: config.validatorModel || undefined }),
      log,
    },
    review: {
      maxFixRounds: config.maxFixRounds,
      checks,
      reviewer: createReviewer({ env, timeoutMs: config.reviewerTimeoutMs, model: config.reviewerModel || undefined }),
      fixer: createFixer({ sandbox: config.sandbox, env, timeoutMs: config.fixerTimeoutMs, model: config.fixerModel || undefined }),
    },
  });

  const controller = new AbortController();
  const stop = () => {
    log('stopping');
    controller.abort();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  log(`factory on ${config.repo}, work dir ${config.workDir}, sandbox ${config.sandbox}`);
  while (!controller.signal.aborted) {
    let worked: string | null = null;
    try {
      worked = await runner.tick(controller.signal);
    } catch (err) {
      log(`tick failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (once) break;
    // Straight on to the next issue after finishing one; otherwise wait.
    if (worked === null) await new Promise((r) => setTimeout(r, config.pollMs));
  }
}

main().catch((err) => {
  console.error('[main] fatal:', err);
  process.exit(1);
});
