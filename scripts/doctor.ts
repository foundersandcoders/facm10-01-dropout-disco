// npm run doctor: checks this box can run the factory, without calling any model.
// Clones the product if needed, runs its checks with the agents' environment, serves the build.
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { runChecks } from '../src/build/checks.js';
import { hasAgentCredentials, productEnv, run } from '../src/build/proc.js';
import { serveStatic } from '../src/build/serve.js';
import { DIST_DIR, ensureValidatorBrowser } from '../src/build/validator.js';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { createWorkspace } from '../src/workspace.js';

loadDotEnv();
const config = loadConfig();
const home = join(config.workDir, 'agent-home');
mkdirSync(home, { recursive: true });
const env = productEnv({ nodeBin: config.productNodeBin, home });
const signal = new AbortController().signal;
const say = (ok: boolean, what: string) => console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`);

const node = await run('node', ['--version'], { cwd: home, env, timeoutMs: 10_000 });
say(node.code === 0 && Number(node.stdout.slice(1).split('.')[0]) >= 24, `product node: ${node.stdout.trim() || node.stderr.trim()}`);
const claude = await run('claude', ['--version'], { cwd: home, env, timeoutMs: 30_000 });
say(claude.code === 0, `claude CLI: ${claude.stdout.trim()}`);
say(hasAgentCredentials(), 'agent credentials (CLAUDE_CODE_OAUTH_TOKEN in the environment, or CODER_* in .env)');
const userns = await run('unshare', ['-Ur', 'true'], { cwd: home, env, timeoutMs: 10_000 });
say(config.sandbox === 'off' || userns.code === 0, `coder sandbox: ${config.sandbox}${userns.code === 0 ? '' : ' (user namespaces blocked here, so "required" cannot start)'}`);

try {
  await ensureValidatorBrowser(env, home, signal);
  say(true, "validator browser (the browser tool's own WebKit)");
} catch (err) {
  say(false, `validator browser: ${err instanceof Error ? err.message : String(err)}`);
}

const repoDir = join(config.workDir, config.repo.split('/')[1]!);
await createWorkspace({ repo: config.repo, dir: repoDir }).prepare('factory/doctor');
const t = Date.now();
const checks = await runChecks(repoDir, signal, { env, timeoutMs: config.checksTimeoutMs });
for (const r of checks.results) say(r.ok, `${r.name}${r.ok ? '' : `\n${r.output}`}`);
console.log(`     checks took ${Math.round((Date.now() - t) / 1000)}s`);
if (checks.ok) {
  const s = await serveStatic(join(repoDir, DIST_DIR), 0);
  const res = await fetch(s.url);
  say(res.ok, `serve the build: ${s.url} -> ${res.status}`);
  await s.close();
}
await run('git', ['checkout', '-q', '--detach'], { cwd: repoDir, env: process.env as Record<string, string>, timeoutMs: 10_000 });
await run('git', ['branch', '-q', '-D', 'factory/doctor'], { cwd: repoDir, env: process.env as Record<string, string>, timeoutMs: 10_000 });
