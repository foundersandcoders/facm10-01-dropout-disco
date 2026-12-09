// npm run demo: the dashboard with pretend work, to see what it looks like running.
// Fake agents (scripts/demo/fake-claude.mjs) stream events through the real agent runner
// and status store. Nothing touches GitHub and no model is called.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runAgent } from '../../src/build/agent.js';
import { startDashboard } from '../../src/dashboard/server.js';
import { FactoryStatus, type AgentRole, type Phase } from '../../src/status.js';

const port = Number(process.env['DEMO_PORT'] ?? 4871);
const dir = mkdtempSync(join(tmpdir(), 'factory-demo-'));
const status = new FactoryStatus({ repo: 'things-we-share/picnic', stateFile: join(dir, 'state.json'), onlyIssues: [4], warnings: ['Demo: pretend agents, no model calls, nothing touches GitHub.'] });
status.setOn(true);
status.setQueue({
  ready: [{ number: 5, title: 'Create and reopen a named personal list', url: '' }, { number: 6, title: 'Add an uncategorised item and reopen the list', url: '' }],
  waiting: [{ number: 7, title: 'Set Picnic’s tone and visual style', url: '' }],
  prsToReview: [],
});
const d = await startDashboard(status, { host: '127.0.0.1', port });
console.log(`demo dashboard: ${d.url}   (in another terminal: DASHBOARD_PORT=${port} npm run watch)`);

const fake = join(import.meta.dirname, 'fake-claude.mjs');
const agent = (role: AgentRole) =>
  runAgent({ cwd: dir, prompt: '', args: [], env: { ...process.env, FAKE_ROLE: role } as Record<string, string>, timeoutMs: 600_000, signal: new AbortController().signal, bin: fake, watch: status.watchAgent(role) }).catch(() => {});
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const step = (p: Phase, round: number) => status.phase(p, round);

for (;;) {
  status.startJob({ kind: 'issue', number: 4, title: 'Show the running release and document rollback', url: 'https://github.com/things-we-share/picnic/issues/4' });
  status.setRunDir(join(dir, 'runs', 'issue-4'));
  status.event('#4 claimed: Show the running release and document rollback');
  step('coder', 1);
  await agent('coder');
  step('checks', 1);
  status.activity('$ pnpm install --frozen-lockfile');
  await wait(1500);
  status.activity('$ pnpm check');
  await wait(2500);
  status.activity('$ pnpm test:e2e');
  await wait(2000);
  step('validator', 1);
  await agent('validator');
  step('publishing', 1);
  await wait(1500);
  status.endJob('PR ready after 1 round(s)', 'https://github.com/things-we-share/picnic/pull/20');
  status.event('#4 passed after 1 round(s)');

  status.startJob({ kind: 'pr', number: 20, title: 'Show the running release and document rollback', url: 'https://github.com/things-we-share/picnic/pull/20' });
  step('reviewer', 1);
  await agent('reviewer');
  step('fixer', 1);
  await agent('fixer');
  step('checks', 1);
  status.activity('$ pnpm check');
  await wait(2500);
  step('publishing', 1);
  await wait(1000);
  status.endJob('reviewed', 'https://github.com/things-we-share/picnic/pull/20');
  status.event('PR #20: 1 major, 2 minor; fixed');
  await wait(8000);
}
