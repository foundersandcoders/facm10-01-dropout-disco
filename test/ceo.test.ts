import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ceoArgs, checkCeoReport, createCeoAgent, buildCeoPrompt, type CeoAgent, type CeoReport } from '../src/ceo/agent.js';
import { forbiddenPath } from '../src/ceo/act.js';
import { loadCeoConfig, type CeoConfig } from '../src/ceo/config.js';
import { createCeo } from '../src/ceo/loop.js';
import { pendingRestart, readCeoView, readLog, readState, requestRestart, RESTART_EXIT_CODE, takeRestartIfIdle, writeState } from '../src/ceo/state.js';
import { ceoLines } from '../src/ceo/view.js';
import { DASHBOARD_HTML } from '../src/dashboard/page.js';
import { startDashboard } from '../src/dashboard/server.js';
import { FactoryStatus } from '../src/status.js';
import { supervise } from '../src/supervisor.js';

const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const sh = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
const env = { ...process.env } as Record<string, string>;

/** A factory checkout on branch factory-x with a bare origin, and a work dir. */
function setup() {
  const origin = tmp('ceo-origin-');
  sh(origin, 'init', '-q', '--bare', '-b', 'main');
  const checkout = tmp('ceo-checkout-');
  sh(checkout, 'init', '-q', '-b', 'factory-x');
  sh(checkout, 'config', 'user.name', 'Bot');
  sh(checkout, 'config', 'user.email', 'bot@example.com');
  mkdirSync(join(checkout, 'src'), { recursive: true });
  writeFileSync(join(checkout, 'src', 'runner.ts'), 'export const x = 1;\n');
  writeFileSync(join(checkout, '.gitignore'), 'node_modules\n');
  sh(checkout, 'add', '-A');
  sh(checkout, 'commit', '-q', '-m', 'init');
  sh(checkout, 'remote', 'add', 'origin', origin);
  sh(checkout, 'push', '-q', 'origin', 'factory-x');
  const workDir = tmp('ceo-work-');
  mkdirSync(join(workDir, 'runs'), { recursive: true });
  writeFileSync(join(workDir, 'factory.log'), 'factory on things-we-share/picnic\n');
  return { origin, checkout, workDir };
}

/** A pretend factory dashboard: serves `status`, records every POST. */
const servers: Server[] = [];
async function fakeFactory(status: Record<string, unknown>) {
  const posts: { path: string; header: string | undefined }[] = [];
  const server = createServer((req, res) => {
    if (req.method === 'POST') {
      posts.push({ path: req.url ?? '', header: req.headers['x-factory'] as string | undefined });
      if (req.url === '/api/off') status['on'] = false;
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(status));
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  return { base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, posts, status };
}
afterEach(() => {
  for (const s of servers.splice(0)) s.close();
});

const baseStatus = () => ({ repo: 'things-we-share/picnic', on: true, blockers: [], warnings: [], onlyIssues: [4], startedAt: 1, job: null, queue: { ready: [], waiting: [], prsToReview: [], checkedAt: null }, finished: [] as unknown[], events: [] as unknown[], agents: [], box: [] });

const report = (r: Partial<CeoReport> = {}): CeoReport => ({ verdict: 'healthy', summary: 'All good.', observations: [], change: null, switchOff: null, ...r });

/** A CEO agent that answers `answers` in turn, and may edit files in the checkout first. */
function fakeAgent(answers: (CeoReport | ((cwd: string) => CeoReport))[]) {
  const calls: { prompt: string; canEdit: boolean }[] = [];
  const agent: CeoAgent = {
    async look(prompt, o) {
      calls.push({ prompt, canEdit: o.canEdit });
      const a = answers[Math.min(calls.length - 1, answers.length - 1)]!;
      return typeof a === 'function' ? a(o.cwd) : a;
    },
  };
  return { agent, calls };
}

function makeCeo(o: { checkout: string; workDir: string; base: string; agent: CeoAgent; config?: Partial<CeoConfig>; verify?: string[][]; clock?: { t: number } }) {
  const clock = o.clock ?? { t: 10_000_000 };
  const config: CeoConfig = { ...loadCeoConfig({}), settleMs: 0, author: 'Guy Bennett-Jones <11245548+Voxoff@users.noreply.github.com>', ...o.config };
  const logs: string[] = [];
  const ceo = createCeo({ config, workDir: o.workDir, checkout: o.checkout, dashboard: o.base, agent: o.agent, env, verifyCommands: o.verify ?? [['node', '-e', 'process.exit(0)']], log: (m) => logs.push(m), now: () => clock.t });
  return { ceo, clock, logs, config };
}
const signal = new AbortController().signal;
const fix = { problem: 'The validator only tells the coder "the app does not load cleanly".', evidence: 'runs/issue-4/round-2-coder-prompt.md', fix: 'Pass the validator’s evidence on.', files: ['src/runner.ts'] };
const editRunner = (r: CeoReport) => (cwd: string) => {
  writeFileSync(join(cwd, 'src', 'runner.ts'), 'export const x = 2;\n');
  return r;
};

describe('CEO: when it looks', () => {
  it('calls the model on the first look, then skips while nothing happens', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report()]);
    const { ceo, clock } = makeCeo({ checkout, workDir, base: f.base, agent });
    expect((await ceo.check(signal)).kind).toBe('looked');
    clock.t += 60_000;
    expect((await ceo.check(signal)).kind).toBe('not-due'); // interval not passed
    clock.t += 15 * 60_000;
    expect((await ceo.check(signal)).kind).toBe('skipped'); // due, but nothing new
    expect(calls).toHaveLength(1);
    expect(readState(workDir).lastCheckAt).toBe(clock.t);
  });

  it('looks when a log line, a run or a finished job is new', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report()]);
    const { ceo, clock } = makeCeo({ checkout, workDir, base: f.base, agent });
    await ceo.check(signal);
    clock.t += 16 * 60_000;
    writeFileSync(join(workDir, 'factory.log'), 'factory on things-we-share/picnic\nPR #18 review crashed: bad ref\n');
    expect((await ceo.check(signal)).kind).toBe('looked');
    expect(calls[1]!.prompt).toContain('PR #18 review crashed: bad ref');
    expect(calls[1]!.prompt).not.toContain('factory on things-we-share/picnic'); // only lines since the last look

    // A job finishing triggers a look before the interval is up.
    clock.t += 60_000;
    mkdirSync(join(workDir, 'runs', 'pr-18-review-1'));
    writeFileSync(join(workDir, 'runs', 'pr-18-review-1', 'review.json'), '{"summary":"s","findings":[]}');
    writeFileSync(join(workDir, 'runs', 'pr-18-review-1', 'transcript-reviewer-round-1.jsonl'), '{}\n');
    f.status['finished'] = [{ kind: 'pr', number: 18, title: 'T', outcome: 'reviewed', url: null, at: clock.t - 1000, durationMs: 5000 }];
    expect((await ceo.check(signal)).kind).toBe('looked');
    expect(calls[2]!.prompt).toContain('"summary":"s"');
    expect(calls[2]!.prompt).toContain('transcript-reviewer-round-1.jsonl');
    expect(calls[2]!.prompt).toContain('Finished: PR #18');
  });

  it('does not count a growing transcript as news', async () => {
    const { checkout, workDir } = setup();
    mkdirSync(join(workDir, 'runs', 'issue-4'));
    writeFileSync(join(workDir, 'runs', 'issue-4', 'transcript-coder-round-1.jsonl'), '{}\n');
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report()]);
    const { ceo, clock } = makeCeo({ checkout, workDir, base: f.base, agent });
    await ceo.check(signal);
    writeFileSync(join(workDir, 'runs', 'issue-4', 'transcript-coder-round-1.jsonl'), '{}\n{}\n{}\n');
    clock.t += 16 * 60_000;
    expect((await ceo.check(signal)).kind).toBe('skipped');
    expect(calls).toHaveLength(1);
  });

  it('after "watch" it looks once more even if nothing is new, then not again', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report({ verdict: 'watch', summary: 'PR #18 may be stuck.' })]);
    const { ceo, clock } = makeCeo({ checkout, workDir, base: f.base, agent });
    await ceo.check(signal);
    clock.t += 16 * 60_000;
    expect((await ceo.check(signal)).kind).toBe('looked');
    expect(calls[1]!.prompt).toContain('PR #18 may be stuck.'); // its own history
    clock.t += 16 * 60_000;
    expect((await ceo.check(signal)).kind).toBe('skipped');
  });

  it('waits while a restart is pending', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report()]);
    requestRestart(workDir, { at: 1, by: 'ceo', reason: 'r', commit: null });
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    expect((await ceo.check(signal)).kind).toBe('restart-pending');
    expect(calls).toHaveLength(0);
  });

  it('records a failed model run and tries again next interval', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const agent: CeoAgent = { look: async () => Promise.reject(new Error('agent timed out')) };
    const { ceo, clock } = makeCeo({ checkout, workDir, base: f.base, agent });
    expect(await ceo.check(signal)).toEqual({ kind: 'error', error: 'agent timed out' });
    expect(readCeoView(workDir)!.lastError).toBe('agent timed out');
    clock.t += 16 * 60_000;
    expect((await ceo.check(signal)).kind).toBe('error'); // not skipped: the last look never happened
  });
});

describe('CEO: stepping in', () => {
  it('commits a green change with the right author and message, pushes it and requests a restart', async () => {
    const { checkout, workDir, origin } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([editRunner(report({ verdict: 'intervene', summary: 'The coder gets no evidence.', change: fix }))]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    const r = await ceo.check(signal);
    expect(calls[0]!.canEdit).toBe(true);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('committed');
    const sha = sh(checkout, 'rev-parse', 'HEAD');
    expect(sh(origin, 'rev-parse', 'factory-x')).toBe(sha);
    expect(sh(checkout, 'log', '-1', '--format=%an <%ae>')).toBe('Guy Bennett-Jones <11245548+Voxoff@users.noreply.github.com>');
    const msg = sh(checkout, 'log', '-1', '--format=%B');
    expect(msg).toMatch(/^CEO: The validator only tells the coder/);
    expect(msg).toContain('Evidence: runs/issue-4/round-2-coder-prompt.md');
    expect(msg).toContain('by the factory CEO agent');
    expect(msg).toContain('Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>');
    expect(pendingRestart(workDir)).toMatchObject({ by: 'ceo', commit: sha });
    expect(readLog(workDir).at(-1)).toMatchObject({ verdict: 'intervene', outcome: 'committed', commit: sha, restartRequested: true });
  });

  it('reverts the change and records it when the checks fail', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([
      (cwd) => {
        writeFileSync(join(cwd, 'src', 'runner.ts'), 'broken');
        writeFileSync(join(cwd, 'src', 'new.ts'), 'new file');
        return report({ verdict: 'intervene', change: fix });
      },
    ]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent, verify: [['node', '-e', 'console.log("2 tests failed"); process.exit(1)']] });
    const r = await ceo.check(signal);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('reverted-checks');
    expect(r.kind === 'looked' && r.entry.note).toContain('2 tests failed');
    expect(readFileSync(join(checkout, 'src', 'runner.ts'), 'utf8')).toBe('export const x = 1;\n');
    expect(existsSync(join(checkout, 'src', 'new.ts'))).toBe(false);
    expect(sh(checkout, 'rev-list', '--count', 'HEAD')).toBe('1'); // nothing committed
    expect(pendingRestart(workDir)).toBeNull();
    expect(readState(workDir).lastChangeAt).not.toBeNull(); // a failed attempt still counts
  });

  it('never changes .env, its own guardrails or the product', async () => {
    expect(forbiddenPath('.env')).toContain('keys');
    expect(forbiddenPath('.env.local')).not.toBeNull();
    expect(forbiddenPath('.env.example')).toBeNull();
    expect(forbiddenPath('src/ceo/act.ts')).not.toBeNull();
    expect(forbiddenPath('scripts/supervise.ts')).not.toBeNull();
    expect(forbiddenPath('package.json')).not.toBeNull();
    expect(forbiddenPath('src/review/loop.ts')).toBeNull();

    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([
      (cwd) => {
        writeFileSync(join(cwd, '.env'), 'ONLY_ISSUES=\n');
        writeFileSync(join(cwd, 'src', 'runner.ts'), 'export const x = 2;\n');
        return report({ verdict: 'intervene', change: fix });
      },
    ]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    const r = await ceo.check(signal);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('reverted-forbidden');
    expect(existsSync(join(checkout, '.env'))).toBe(false);
    expect(readFileSync(join(checkout, 'src', 'runner.ts'), 'utf8')).toBe('export const x = 1;\n');
  });

  it('holds a change to a permission rule for a person, as a patch', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([
      (cwd) => {
        writeFileSync(join(cwd, 'src', 'runner.ts'), "export const x = 1;\nconst rules = ['Bash(rm *)'];\n");
        return report({ verdict: 'intervene', change: fix });
      },
    ]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    const r = await ceo.check(signal);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('held-sensitive');
    const [patch] = readdirSync(join(workDir, 'ceo', 'proposals'));
    expect(readFileSync(join(workDir, 'ceo', 'proposals', patch!), 'utf8')).toContain("+const rules = ['Bash(rm *)'];");
    expect(readFileSync(join(checkout, 'src', 'runner.ts'), 'utf8')).toBe('export const x = 1;\n');
    expect(pendingRestart(workDir)).toBeNull();
  });

  it('allows one change per CEO_MIN_CHANGE_INTERVAL_MS', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const clock = { t: 10_000_000 };
    writeState(workDir, { ...readState(workDir), lastChangeAt: clock.t - 10 * 60_000 });
    const { agent, calls } = fakeAgent([report({ verdict: 'intervene', change: fix })]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent, clock });
    const r = await ceo.check(signal);
    expect(calls[0]!.canEdit).toBe(false);
    expect(calls[0]!.prompt).toContain('You may NOT change any file this time');
    expect(r.kind === 'looked' && r.entry.outcome).toBe('held-rate-limit');
  });

  it('reverts edits made without an "intervene" verdict', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([editRunner(report({ verdict: 'watch' }))]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    const r = await ceo.check(signal);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('reverted-unasked');
    expect(readFileSync(join(checkout, 'src', 'runner.ts'), 'utf8')).toBe('export const x = 1;\n');
  });

  it('does not change code when the checkout has someone else’s uncommitted work, or is on main', async () => {
    const { checkout, workDir } = setup();
    writeFileSync(join(checkout, 'src', 'wip.ts'), 'a teammate is editing\n');
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report({ verdict: 'intervene', change: fix })]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    await ceo.check(signal);
    expect(calls[0]!.canEdit).toBe(false);
    expect(existsSync(join(checkout, 'src', 'wip.ts'))).toBe(true);

    const s2 = setup();
    sh(s2.checkout, 'checkout', '-q', '-b', 'main');
    const b = fakeAgent([report()]);
    await makeCeo({ checkout: s2.checkout, workDir: s2.workDir, base: f.base, agent: b.agent }).ceo.check(signal);
    expect(b.calls[0]!.canEdit).toBe(false);
  });
});

describe('CEO: observe mode and the off switch', () => {
  it('observe mode reports only: no edit tools, no commit, no switch', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent, calls } = fakeAgent([report({ verdict: 'intervene', change: fix, switchOff: 'The same crash three times.' })]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent, config: { mode: 'observe' } });
    const r = await ceo.check(signal);
    expect(calls[0]!.canEdit).toBe(false);
    expect(r.kind === 'looked' && r.entry.outcome).toBe('held-observe');
    expect(f.posts).toEqual([]);
    expect(ceoArgs({ canEdit: false, runsDir: '/r', statusUrl: 'u' }).join(' ')).not.toMatch(/Edit|Write/);
    expect(ceoArgs({ canEdit: true, runsDir: '/r', statusUrl: 'u' }).join(' ')).toMatch(/Edit,Write/);
  });

  it('switches the factory off (never on), with the header, and says why', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([report({ verdict: 'intervene', summary: 'The reviewer crashes every time.', switchOff: 'The reviewer crashed three times on the same error.' })]);
    const { ceo } = makeCeo({ checkout, workDir, base: f.base, agent });
    const r = await ceo.check(signal);
    expect(f.posts).toEqual([{ path: '/api/off', header: '1' }]);
    expect(r.kind === 'looked' && r.entry.switchedOff).toBe('The reviewer crashed three times on the same error.');
    expect(readCeoView(workDir)!.switchedOff!.reason).toContain('three times');

    // No code path in the CEO turns the factory on.
    for (const file of readdirSync(join(import.meta.dirname, '..', 'src', 'ceo'))) {
      expect(readFileSync(join(import.meta.dirname, '..', 'src', 'ceo', file), 'utf8')).not.toContain('/api/on');
    }
  });
});

describe('CEO agent', () => {
  it('runs a fake CLI and parses its structured report', async () => {
    const dir = tmp('ceo-agent-');
    const bin = join(dir, 'fake-claude.cjs');
    const out = { verdict: 'watch', summary: 'PR #18 may be stuck.', observations: [{ severity: 'major', what: 'no new commit', evidence: 'fix.json' }], change: null, switchOff: null };
    writeFileSync(
      bin,
      `#!/usr/bin/env node\nconst a = process.argv.slice(2);\nconst e = (x) => process.stdout.write(JSON.stringify(x) + '\\n');\nrequire('node:fs').writeFileSync(${JSON.stringify(join(dir, 'args.json'))}, JSON.stringify(a));\ne({type:'system',subtype:'init',model:'claude-opus-5-5'});\ne({type:'assistant',message:{id:'m1',content:[{type:'tool_use',name:'Read',input:{file_path:'FACTORY.md'}}]}});\ne({type:'result',is_error:false,result:'',session_id:'s',structured_output:${JSON.stringify(out)}});\n`,
      { mode: 0o755 },
    );
    const agent = createCeoAgent({ env, timeoutMs: 30_000, bin });
    const r = await agent.look('look', { cwd: dir, canEdit: false, runsDir: '/runs', statusUrl: 'http://127.0.0.1:4870/api/status', signal });
    expect(r).toMatchObject({ verdict: 'watch', observations: [{ severity: 'major' }] });
    const args = JSON.parse(readFileSync(join(dir, 'args.json'), 'utf8')) as string[];
    expect(args).toContain('--json-schema');
    expect(args[args.indexOf('--add-dir') + 1]).toBe('/runs');
    expect(args.join(' ')).toContain('Bash(curl -s http://127.0.0.1:4870/api/status)');
    expect(args.join(' ')).toContain('Bash(gh pr view *)');
    expect(args.join(' ')).not.toMatch(/Bash\(gh api|Bash\(git push|Bash\(git commit/);
  });

  it('rejects a report without a valid verdict', () => {
    expect(() => checkCeoReport({ verdict: 'panic' })).toThrow(/verdict/);
    expect(checkCeoReport({ verdict: 'healthy', summary: 's', observations: [], change: null, switchOff: '  ' }).switchOff).toBeNull();
  });

  it('writes the bar and the real examples into the prompt', () => {
    const p = buildCeoPrompt({ checkout: '/f', runsDir: '/w/runs', statusUrl: 'u', status: null, changes: [], runs: [], logTail: '', history: [], recentCommits: '', noChangeReason: null });
    expect(p).toContain('the crash marker blocked that PR');
    expect(p).toContain('silently undid the fixer');
    expect(p).toContain('shadcn Popover');
    expect(p).toContain('a single minor review finding');
    expect(p).toContain('Never change the product');
    expect(p).toContain('plain English');
    expect(p).toContain('You MAY change');
  });
});

describe('restart', () => {
  it('is taken only when idle and supervised', () => {
    const workDir = tmp('ceo-restart-');
    requestRestart(workDir, { at: 1, by: 'ceo', reason: 'new code', commit: 'abc' });
    expect(takeRestartIfIdle(workDir, { jobRunning: true, supervised: true })).toBeNull();
    expect(takeRestartIfIdle(workDir, { jobRunning: false, supervised: false })).toBeNull();
    expect(pendingRestart(workDir)).not.toBeNull();
    expect(takeRestartIfIdle(workDir, { jobRunning: false, supervised: true })).toMatchObject({ reason: 'new code' });
    expect(pendingRestart(workDir)).toBeNull();
  });

  it('the supervisor restarts on the restart exit code and stops for good on any other exit', async () => {
    const dir = tmp('ceo-sup-');
    const counter = join(dir, 'count');
    // Exits with the restart code twice, then 0 (a normal stop).
    const script = join(dir, 'child.mjs');
    writeFileSync(script, `import fs from 'node:fs';\nconst f=${JSON.stringify(counter)};\nconst n=fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0;\nfs.writeFileSync(f,String(n+1));\nif(process.env.FACTORY_SUPERVISED!=='1')process.exit(9);\nprocess.exit(n<2?${RESTART_EXIT_CODE}:0);\n`);
    const ceo = join(dir, 'ceo.mjs');
    writeFileSync(ceo, `setInterval(()=>{},1000);process.on('SIGTERM',()=>process.exit(0));\n`);
    const lines: string[] = [];
    const s = supervise({ cwd: dir, env: process.env, factory: { name: 'factory', cmd: process.execPath, args: [script], logFile: join(dir, 'factory.log') }, ceo: { name: 'CEO', cmd: process.execPath, args: [ceo] }, restartDelayMs: 10, print: (l) => lines.push(l) });
    expect(await s.done).toBe(0);
    expect(readFileSync(counter, 'utf8')).toBe('3');
    expect(s.restarts).toEqual({ factory: 2, ceo: 0 });
    expect(lines.join('')).toContain('stopping everything');
  });

  it('the supervisor restarts a crashed factory, and gives up after a crash loop', async () => {
    const dir = tmp('ceo-sup3-');
    const counter = join(dir, 'count');
    // Crashes (exit 1) twice, then stops cleanly.
    const script = join(dir, 'child.mjs');
    writeFileSync(script, `import fs from 'node:fs';\nconst f=${JSON.stringify(counter)};\nconst n=fs.existsSync(f)?Number(fs.readFileSync(f,'utf8')):0;\nfs.writeFileSync(f,String(n+1));\nprocess.exit(n<2?1:0);\n`);
    const lines: string[] = [];
    const s = supervise({ cwd: dir, env: process.env, factory: { name: 'factory', cmd: process.execPath, args: [script] }, crashDelaysMs: [10], print: (l) => lines.push(l) });
    expect(await s.done).toBe(0);
    expect(readFileSync(counter, 'utf8')).toBe('3');
    expect(lines.join('')).toContain('crashed (exit 1); starting it again');

    const always = join(dir, 'always.mjs');
    writeFileSync(always, 'process.exit(1);\n');
    let gaveUp = '';
    const s2 = supervise({ cwd: dir, env: process.env, factory: { name: 'factory', cmd: process.execPath, args: [always] }, crashDelaysMs: [10], print: () => {}, onGiveUp: (w) => (gaveUp = w) });
    expect(await s2.done).toBe(1);
    expect(gaveUp).toContain('crashed 6 times');
  });

  it('the supervisor stops both children on stop()', async () => {
    const dir = tmp('ceo-sup2-');
    const forever = join(dir, 'f.mjs');
    writeFileSync(forever, `setInterval(()=>{},1000);process.on('SIGTERM',()=>process.exit(0));\n`);
    const s = supervise({ cwd: dir, env: process.env, factory: { name: 'factory', cmd: process.execPath, args: [forever] }, ceo: { name: 'CEO', cmd: process.execPath, args: [forever] }, print: () => {} });
    setTimeout(() => s.stop(), 200);
    expect(await s.done).toBe(0);
    expect(s.restarts).toEqual({ factory: 0, ceo: 0 });
  });
});

describe('CEO on the dashboards', () => {
  it('/api/status carries the CEO view, and the page has its section', async () => {
    const { checkout, workDir } = setup();
    const f = await fakeFactory(baseStatus());
    const { agent } = fakeAgent([editRunner(report({ verdict: 'intervene', summary: 'The coder gets no evidence.', change: fix }))]);
    await makeCeo({ checkout, workDir, base: f.base, agent }).ceo.check(signal);

    const status = new FactoryStatus({ repo: 'o/r', stateFile: join(workDir, 'state.json'), onlyIssues: null });
    const d = await startDashboard(status, { host: '127.0.0.1', port: 0, workDir });
    try {
      const s = (await (await fetch(`${d.url}/api/status`)).json()) as { ceo: { verdict: string; summary: string; lastChange: { outcome: string; commit: string }; restartPending: unknown } };
      expect(s.ceo).toMatchObject({ verdict: 'intervene', summary: 'The coder gets no evidence.', lastChange: { outcome: 'committed' } });
      expect(s.ceo.restartPending).not.toBeNull();
    } finally {
      await d.close();
    }
    expect(DASHBOARD_HTML).toContain('id="ceo"');
    expect(DASHBOARD_HTML).toContain('.pill.intervene');
  });

  it('the terminal section colours the verdict and shows the change and a pending restart', () => {
    const tag = (t: string) => (s: string) => `<${t}>${s}</${t}>`;
    const p = { green: tag('g'), yellow: tag('y'), red: tag('r'), dim: (s: string) => s, bold: (s: string) => s };
    const now = 1_000_000_000;
    const lines = ceoLines(
      { lastCheckAt: now - 60_000, lastLookAt: now - 5 * 60_000, verdict: 'watch', summary: 'PR #18 may be stuck.', majors: 0, lastChange: { at: now - 3_600_000, problem: 'Crash marker blocks reviews.', outcome: 'committed', commit: 'abcdef1234' }, switchedOff: null, restartPending: { at: now, by: 'ceo', reason: 'Crash marker blocks reviews.', commit: 'abcdef1234' }, lastError: null },
      now,
      p,
    ).join('\n');
    expect(lines).toContain('<y>● WATCH</y>');
    expect(lines).toContain('last look 5m ago');
    expect(lines).toContain('Restart pending');
    expect(lines).toContain('<g>committed</g> abcdef1 Crash marker blocks reviews.');
    expect(ceoLines(null, now, p)[0]).toContain('has not looked yet');
    expect(ceoLines({ lastCheckAt: now, lastLookAt: now, verdict: 'healthy', summary: '', majors: 0, lastChange: null, switchedOff: null, restartPending: null, lastError: null }, now, p)[0]).toContain('<g>● HEALTHY</g>');
  });
});
