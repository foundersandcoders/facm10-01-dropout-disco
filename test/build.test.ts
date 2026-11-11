import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import vm from 'node:vm';
import { afterEach, describe, expect, it } from 'vitest';
import { createBus } from '../src/bus.js';
import { FACTORY_ENV_KEYS, loadConfig, type Config } from '../src/config.js';
import { createQueries, openDb, type Queries } from '../src/db/index.js';
import type { FactoryEvent, ValidatorReport } from '../src/types.js';
import { diffAssumptions, parseAssumptionLine } from '../src/build/assumptions.js';
import { buildCoderPrompt, coderArgs, coderSettings, denyRules } from '../src/build/coder.js';
import { createBuildQueue, type FactoryBuild } from '../src/build/index.js';
import { coderFeedback, redactScenarioText } from '../src/build/loop.js';
import { createPreview } from '../src/build/preview.js';
import { agentAuthEnv, childEnv, run } from '../src/build/proc.js';
import {
  browserAgentArgs,
  buildValidatorPrompt,
  createValidator,
  normalizeReport,
  parseValidatorReport,
  type BrowserAgent,
} from '../src/build/validator.js';
import type { Coder, ScenarioInput, Validator } from '../src/build/types.js';

// ---------- helpers ----------

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

function tmp(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), `factory-build-${name}-`));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();
}

/** A product repo with a committed SPEC.md. Returns the commit hash. */
function initProduct(dir: string, spec: string): string {
  git(dir, 'init', '-q');
  writeFileSync(join(dir, 'SPEC.md'), spec);
  git(dir, 'add', 'SPEC.md');
  git(dir, 'commit', '-q', '-m', 'Initial spec (events 1)');
  return git(dir, 'rev-parse', 'HEAD');
}

function commitSpec(dir: string, spec: string, message: string): string {
  writeFileSync(join(dir, 'SPEC.md'), spec);
  git(dir, 'add', 'SPEC.md');
  git(dir, 'commit', '-q', '-m', message);
  return git(dir, 'rev-parse', 'HEAD');
}

interface Rig {
  config: Config;
  q: Queries;
  bus: ReturnType<typeof createBus>;
  events: FactoryEvent[];
  productDir: string;
  scenariosDir: string;
  previewDir: string;
  promptLogDir: string;
  logs: string[];
  start(deps: { coder?: Coder; validator?: Validator }): FactoryBuild;
}

function rig(overrides: Record<string, string> = {}): Rig {
  const root = tmp('rig');
  const productDir = join(root, 'product');
  const scenariosDir = join(root, 'scenarios');
  const previewDir = join(root, 'preview', 'current');
  const promptLogDir = join(root, 'prompts');
  for (const d of [productDir, scenariosDir, previewDir]) mkdirSync(d, { recursive: true });
  const config = loadConfig({
    PRODUCT_DIR: productDir,
    DB_PATH: ':memory:',
    PREVIEW_URL: 'https://preview.example.test',
    MAX_ROUNDS: '3',
    PASS_THRESHOLD: '0.8',
    ...overrides,
  });
  const db = openDb(':memory:');
  cleanups.push(() => void db.close());
  const q = createQueries(db);
  const bus = createBus();
  const events: FactoryEvent[] = [];
  for (const type of ['build_started', 'build_finished', 'decision_raised'] as const) {
    bus.on(type, (e) => void events.push(e));
  }
  const logs: string[] = [];
  return {
    config,
    q,
    bus,
    events,
    productDir,
    scenariosDir,
    previewDir,
    promptLogDir,
    logs,
    start(deps) {
      const build = createBuildQueue({
        config,
        q,
        bus,
        scenariosDir,
        previewDir,
        previewPort: 0,
        promptLogDir,
        log: (m) => void logs.push(m),
        ...deps,
      });
      cleanups.push(() => build.stop());
      return build;
    },
  };
}

/** A fake build output directory with an index.html. */
function fakeDist(marker = 'ok'): string {
  const dir = tmp('dist');
  writeFileSync(join(dir, 'index.html'), `<!doctype html><title>${marker}</title><div id="root">${marker}</div>`);
  return dir;
}

const report = (results: Array<[number, boolean, string]>, smokeOk = true): ValidatorReport => ({
  results: results.map(([scenarioId, pass, observed]) => ({ scenarioId, pass, observed })),
  score: results.length === 0 ? 1 : results.filter((r) => r[1]).length / results.length,
  smokeOk,
});

function deferred<T = void>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const finished = (events: FactoryEvent[]) =>
  events.filter((e): e is Extract<FactoryEvent, { type: 'build_finished' }> => e.type === 'build_finished');

function scenarioStrings(scenarios: Array<{ title: string; steps: string[]; expected: string }>): string[] {
  return scenarios.flatMap((s) => [s.title, s.expected, ...s.steps]);
}

// ---------- pure pieces ----------

describe('assumptions parsing', () => {
  it('parses the documented line format', () => {
    expect(parseAssumptionLine('- Start value? | 0 / 1 | 0')).toEqual({ question: 'Start value?', options: ['0', '1'], chosen: '0' });
    expect(parseAssumptionLine('- Theme | light, dark or system | system')).toEqual({
      question: 'Theme',
      options: ['light', 'dark', 'system'],
      chosen: 'system',
    });
    // The choice is always one of the options.
    expect(parseAssumptionLine('- Limit? | none | cap at 99')?.options).toEqual(['none', 'cap at 99']);
    expect(parseAssumptionLine('- Sort order | newest first')).toEqual({ question: 'Sort order', options: ['newest first'], chosen: 'newest first' });
    expect(parseAssumptionLine('- just a note')).toBeNull();
    expect(parseAssumptionLine('- | a / b | a')).toBeNull();
  });

  it('returns only lines that are new since the last build', () => {
    const before = ['- A? | x / y | x'];
    const after = ['- A? | x / y | x', '-  B? | p / q | q', '- B? | p / q | q', '- not an assumption'];
    expect(diffAssumptions(before, after)).toEqual([{ question: 'B?', options: ['p', 'q'], chosen: 'q' }]);
  });
});

describe('validator report parsing', () => {
  const good = '{"results":[{"scenarioId":1,"pass":true,"observed":"ok"},{"scenarioId":2,"pass":false,"observed":"nope"}],"score":0.5,"smokeOk":true}';

  it('accepts exactly one JSON object, optionally fenced', () => {
    expect(parseValidatorReport(good, [1, 2]).results).toHaveLength(2);
    expect(parseValidatorReport('```json\n' + good + '\n```', [1, 2]).score).toBe(0.5);
    expect(parseValidatorReport('{"results":[],"score":1,"smokeOk":true}', [])).toEqual({ results: [], score: 1, smokeOk: true });
  });

  it('rejects anything else', () => {
    const bad: Array<[string, number[]]> = [
      ['Here is the report: ' + good, [1, 2]],
      [good + '\nDone.', [1, 2]],
      ['[' + good + ']', [1, 2]],
      ['not json', []],
      [good, [1]], // result for a scenario that is not active
      [good, [1, 2, 3]], // a scenario without a result
      ['{"results":[{"scenarioId":1,"pass":true,"observed":"a"},{"scenarioId":1,"pass":true,"observed":"b"}],"score":1,"smokeOk":true}', [1]],
      ['{"results":[{"scenarioId":"1","pass":true,"observed":"a"}],"score":1,"smokeOk":true}', [1]],
      ['{"results":[{"scenarioId":1,"pass":"yes","observed":"a"}],"score":1,"smokeOk":true}', [1]],
      ['{"results":[{"scenarioId":1,"pass":true}],"score":1,"smokeOk":true}', [1]],
      ['{"results":[],"score":"1","smokeOk":true}', []],
      ['{"results":[],"score":1}', []],
      ['{"results":[],"score":2,"smokeOk":true}', []],
    ];
    for (const [text, ids] of bad) expect(() => parseValidatorReport(text, ids), text).toThrow();
  });

  it('recomputes the score instead of trusting the agent', () => {
    expect(normalizeReport({ ...report([[1, true, ''], [2, false, 'x']]), score: 1 }).score).toBe(0.5);
    expect(normalizeReport({ results: [], score: 0.3, smokeOk: true }).score).toBe(1);
    expect(normalizeReport({ ...report([[1, true, '']]), smokeOk: false }).score).toBe(0);
  });
});

describe('coder prompt and feedback', () => {
  const scenarios: ScenarioInput[] = [
    { id: 1, title: 'Reset returns the counter to zero', steps: ['Tap the plus button twice', 'Tap the Reset button'], expected: 'The count shows 0' },
  ];

  it('asks for a scaffold only on an empty repo and carries feedback verbatim', () => {
    const first = buildCoderPrompt({ scaffold: true, round: 1, feedback: [] });
    expect(first).toMatch(/scaffold a Vite \+ React \+ TypeScript project/);
    expect(first).toContain('SPEC.md');
    expect(first).toContain('ASSUMPTIONS.md');
    expect(first).toContain('- question | option A / option B | what I chose');
    const later = buildCoderPrompt({ scaffold: false, round: 2, feedback: ['The number stayed at 1.'] });
    expect(later).not.toMatch(/scaffold/);
    expect(later).toContain('- The number stayed at 1.');
  });

  it('redacts scenario text that a validator copied into observed', () => {
    const leaky = 'I did "tap the  RESET button" but expected: The count shows 0, saw 2.';
    const clean = redactScenarioText(leaky, scenarios);
    expect(clean).toBe('I did "[redacted]" but expected: [redacted], saw 2.');
    const fb = coderFeedback(report([[1, false, leaky]]), undefined, scenarios);
    for (const s of scenarioStrings(scenarios)) expect(fb.join('\n').toLowerCase()).not.toContain(s.toLowerCase());
  });

  it('gives the coder the build error when the product does not build', () => {
    const r: ValidatorReport = { results: [{ scenarioId: 1, pass: false, observed: 'could not be built' }], score: 0, smokeOk: false };
    expect(coderFeedback(r, '`npm run build` failed: TS2304 Cannot find name x', scenarios)).toEqual([
      '`npm run build` failed: TS2304 Cannot find name x',
    ]);
  });
});

describe('agent process setup', () => {
  it('strips every factory variable and never forwards the factory API key', () => {
    const env: Record<string, string> = { PATH: '/bin', HOME: '/home/x', CODER_ANTHROPIC_API_KEY: 'coder-key' };
    for (const k of FACTORY_ENV_KEYS) env[k] = `secret-${k}`;
    const child = childEnv(env, agentAuthEnv(env));
    expect(child['PATH']).toBe('/bin');
    for (const k of FACTORY_ENV_KEYS) if (k !== 'ANTHROPIC_API_KEY') expect(child[k], k).toBeUndefined();
    expect(child['ANTHROPIC_API_KEY']).toBe('coder-key');
    expect(child['CODER_ANTHROPIC_API_KEY']).toBeUndefined();
    expect(JSON.stringify(child)).not.toContain('secret-');
    // No coder credential configured: the child gets no API key at all.
    expect(childEnv({ ANTHROPIC_API_KEY: 'factory', PATH: '/bin' }, agentAuthEnv({ ANTHROPIC_API_KEY: 'factory' }))).toEqual({ PATH: '/bin' });
  });

  it('confines the coder: sandbox required, factory folders denied, product left open', () => {
    const root = tmp('layout');
    for (const d of ['product', 'scenarios', 'preview', 'src', 'data']) mkdirSync(join(root, d));
    const product = join(root, 'product');
    const opts = { denyDirs: [root, join(root, 'scenarios')] };

    const rules = denyRules(product, opts.denyDirs);
    expect(rules).toContain(`Read(/${join(root, 'scenarios')}/**)`);
    expect(rules).toContain(`Edit(/${join(root, 'src')}/**)`);
    expect(rules.some((r) => r.includes(product))).toBe(false);
    expect(rules).not.toContain(`Read(/${root}/**)`);

    const settings = coderSettings(product, opts) as {
      permissions: Record<string, unknown>;
      sandbox: { enabled: boolean; failIfUnavailable: boolean; allowUnsandboxedCommands: boolean; filesystem: { denyRead: string[]; allowRead: string[] } };
    };
    expect(settings.permissions['blockReadsOutsideWorkingDirectories']).toBe(true);
    expect(settings.permissions['blockWritesOutsideWorkingDirectories']).toBe(true);
    expect(settings.sandbox).toMatchObject({ enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false });
    expect(settings.sandbox.filesystem.denyRead).toContain(root);
    expect(settings.sandbox.filesystem.allowRead).toEqual([product]);

    const args = coderArgs(product, opts);
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,Edit,Write,Glob,Grep,Bash');
    expect(args).toContain('--strict-mcp-config');

    // Without the OS sandbox, Bash is never allowed wholesale.
    const off = coderArgs(product, { ...opts, sandbox: 'off' });
    const allowed = off[off.indexOf('--allowedTools') + 1]!.split(',');
    expect(allowed).not.toContain('Bash');
    expect(allowed).toContain('Bash(npm run *)');
    expect(coderSettings(product, { ...opts, sandbox: 'off' })['sandbox']).toBeUndefined();
  });

  it('gives the validator agent a browser and read access only', () => {
    const args = browserAgentArgs('http://127.0.0.1:5999');
    expect(args[args.indexOf('--tools') + 1]).toBe('Read');
    expect(args[args.indexOf('--allowedTools') + 1]).toBe('Read,mcp__playwright');
    const mcp = JSON.parse(args[args.indexOf('--mcp-config') + 1]!) as { mcpServers: { playwright: { args: string[] } } };
    expect(mcp.mcpServers.playwright.args).toEqual(expect.arrayContaining(['--headless', '--isolated', 'http://127.0.0.1:5999']));
    expect(buildValidatorPrompt('http://127.0.0.1:5999', 2)).toContain('./current.json');
    expect(buildValidatorPrompt('http://127.0.0.1:5999', 0)).not.toContain('current.json');
  });

  it('kills a child that outlives its timeout', async () => {
    const started = Date.now();
    const r = await run('node', ['-e', 'setTimeout(() => {}, 60000)'], { cwd: tmpdir(), env: childEnv(), timeoutMs: 300 });
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});

describe('preview', () => {
  it('replaces the directory content, keeps .gitkeep, and serves with SPA fallback', async () => {
    const previewDir = tmp('preview');
    writeFileSync(join(previewDir, '.gitkeep'), '');
    writeFileSync(join(previewDir, 'old.js'), 'old');
    const preview = createPreview({ previewDir, port: 0, host: '127.0.0.1' });
    cleanups.push(() => preview.stop());
    await preview.ready();
    const base = `http://127.0.0.1:${preview.port()}`;
    expect((await fetch(base)).status).toBe(503);

    await preview.publish(fakeDist('first'));
    expect(readdirSync(previewDir).sort()).toEqual(['.gitkeep', 'index.html']);
    expect(await (await fetch(base)).text()).toContain('first');
    expect(await (await fetch(`${base}/some/route`)).text()).toContain('first');
    expect((await fetch(`${base}/missing.js`)).status).toBe(404);
    expect((await fetch(`${base}/..%2f..%2fetc/passwd`)).status).not.toBe(200);

    await preview.publish(fakeDist('second'));
    expect(await (await fetch(base)).text()).toContain('second');
    await expect(preview.publish(tmp('empty'))).rejects.toThrow(/index\.html/);
    expect(await (await fetch(base)).text()).toContain('second');
  });
});

// ---------- queue + loop with mocked agents ----------

describe('build queue (mocked agents)', () => {
  it('passes in one round, publishes the preview and reports the spec summary', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    const prompts: string[] = [];
    const coder: Coder = {
      async run({ prompt, productDir }) {
        prompts.push(prompt);
        writeFileSync(join(productDir, 'package.json'), '{"name":"x"}\n');
        return { summary: 'done' };
      },
    };
    const validator: Validator = { validate: async () => ({ report: report([]), distDir: fakeDist('live') }) };
    const build = r.start({ coder, validator });

    r.bus.emit({ type: 'spec_changed', commit, summary: 'Add a counter', chatId: 'chat-1' });
    await build.idle();

    expect(r.events.map((e) => e.type)).toEqual(['build_started', 'build_finished']);
    expect(r.events[0]).toEqual({ type: 'build_started', buildId: 1, chatId: 'chat-1' });
    expect(r.events[1]).toEqual({
      type: 'build_finished',
      buildId: 1,
      status: 'passed',
      score: 1,
      previewUrl: 'https://preview.example.test',
      failures: [],
      summary: 'Add a counter',
      chatId: 'chat-1',
    });
    const row = r.q.getBuild(1)!;
    expect(row).toMatchObject({ specCommit: commit, status: 'passed', round: 1, score: 1, previewUrl: 'https://preview.example.test' });
    expect(row.report).toEqual({ results: [], score: 1, smokeOk: true });
    expect(row.startedAt).not.toBeNull();
    expect(row.finishedAt).not.toBeNull();

    expect(readFileSync(join(r.previewDir, 'index.html'), 'utf8')).toContain('live');
    expect(await (await fetch(`http://127.0.0.1:${build.previewPort()}/`)).text()).toContain('live');

    // Empty repo on round 1: the prompt asks for the scaffold.
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/scaffold a Vite \+ React \+ TypeScript/);
    // The coder's work was committed; SPEC.md's commit is still the spec commit.
    expect(git(r.productDir, 'log', '--format=%s')).toBe('Build 1 round 1\nInitial spec (events 1)');
    expect(git(r.productDir, 'status', '--porcelain')).toBe('');
    // Prompt log for the "grep the prompts" check.
    expect(readFileSync(join(r.promptLogDir, 'build-1-round-1.txt'), 'utf8')).toBe(prompts[0]);
  });

  it('fails after MAX_ROUNDS, feeding the coder nothing but observed text', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    const scenario = { title: 'Totals add up correctly', steps: ['Enter 2 in the first field', 'Press the Sum button'], expected: 'Total reads 4 exactly' };
    const id = r.q.insertScenario(scenario);
    const prompts: string[] = [];
    const seenByValidator: ScenarioInput[][] = [];
    let round = 0;
    const coder: Coder = { run: async ({ prompt }) => (prompts.push(prompt), { summary: '' }) };
    const validator: Validator = {
      async validate({ scenarios }) {
        seenByValidator.push(scenarios);
        round++;
        // Round 2 leaks the expected text; the loop must scrub it.
        const observed = round === 2 ? `Wanted "${scenario.expected}" but the total field said ${round}.` : `The total field said ${round}.`;
        return { report: report([[id, false, observed]]), distDir: fakeDist() };
      },
    };
    const build = r.start({ coder, validator });
    r.bus.emit({ type: 'spec_changed', commit, summary: 'Sum', chatId: 'c' });
    await build.idle();

    expect(seenByValidator[0]).toEqual([{ id, ...scenario }]);
    expect(prompts).toHaveLength(3);
    expect(prompts[0]).not.toContain('tester');
    expect(prompts[1]).toContain('- The total field said 1.');
    expect(prompts[2]).toContain('- Wanted "[redacted]" but the total field said 2.');
    for (const p of prompts) for (const s of scenarioStrings([scenario])) expect(p).not.toContain(s);

    const done = finished(r.events)[0]!;
    expect(done).toMatchObject({ status: 'failed', score: 0, previewUrl: null, failures: ['The total field said 3.'] });
    expect(r.q.getBuild(1)).toMatchObject({ status: 'failed', round: 3, score: 0, previewUrl: null });
    expect(existsSync(join(r.previewDir, 'index.html'))).toBe(false);
  });

  it('survives a crashing coder and a crashing validator, and keeps working', async () => {
    const r = rig();
    const c1 = initProduct(r.productDir, '# Spec\n');
    let mode: 'coder' | 'validator' | 'ok' = 'coder';
    const coder: Coder = {
      async run() {
        if (mode === 'coder') throw new Error('agent timed out after 15 min');
        return { summary: '' };
      },
    };
    const validator: Validator = {
      async validate() {
        if (mode === 'validator') throw new Error('validator returned an invalid report twice: not json');
        return { report: report([]), distDir: fakeDist() };
      },
    };
    const build = r.start({ coder, validator });

    build.enqueue(c1, { chatId: 'c' });
    await build.idle();
    expect(finished(r.events)[0]).toMatchObject({ status: 'failed', score: null, failures: ['agent timed out after 15 min'] });
    expect(r.q.getBuild(1)).toMatchObject({ status: 'failed', score: null });

    mode = 'validator';
    const c2 = commitSpec(r.productDir, '# Spec 2\n', 'Second');
    build.enqueue(c2);
    await build.idle();
    expect(finished(r.events)[1]).toMatchObject({ status: 'failed', score: null, chatId: 'c', summary: 'Second' });
    expect(finished(r.events)[1]!.failures[0]).toMatch(/invalid report twice/);

    mode = 'ok';
    const c3 = commitSpec(r.productDir, '# Spec 3\n', 'Third');
    build.enqueue(c3);
    await build.idle();
    expect(finished(r.events)[2]).toMatchObject({ status: 'passed', score: 1, summary: 'Third' });
    expect(r.q.listBuilds().map((b) => b.status)).toEqual(['failed', 'failed', 'passed']);
  });

  it('keeps the earlier score when a later round crashes', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    const id = r.q.insertScenario({ title: 'Something specific', steps: ['Do the thing'], expected: 'It worked fine' });
    let n = 0;
    const coder: Coder = {
      async run() {
        if (++n === 2) throw new Error('boom');
        return { summary: '' };
      },
    };
    const validator: Validator = { validate: async () => ({ report: report([[id, false, 'Nothing happened.']]), distDir: fakeDist() }) };
    const build = r.start({ coder, validator });
    build.enqueue(commit);
    await build.idle();
    expect(finished(r.events)[0]).toMatchObject({ status: 'failed', score: 0, failures: ['boom'], chatId: '' });
  });

  it('runs one build at a time and collapses commits that arrive meanwhile; the old build ends stale', async () => {
    const r = rig();
    const c1 = initProduct(r.productDir, '# v1\n');
    const c2 = commitSpec(r.productDir, '# v2\n', 'v2');
    const c3 = commitSpec(r.productDir, '# v3\n', 'v3');
    const c4 = commitSpec(r.productDir, '# v4\n', 'v4');

    const gates = [deferred(), deferred()];
    let active = 0;
    let maxActive = 0;
    let calls = 0;
    const coder: Coder = {
      async run() {
        active++;
        maxActive = Math.max(maxActive, active);
        await gates[calls++]!.promise;
        active--;
        return { summary: '' };
      },
    };
    const validator: Validator = { validate: async () => ({ report: report([]), distDir: fakeDist(`build-${calls}`) }) };
    const build = r.start({ coder, validator });

    r.bus.emit({ type: 'spec_changed', commit: c1, summary: 'one', chatId: 'c' });
    await new Promise((res) => setTimeout(res, 20));
    expect(r.q.getBuild(1)!.status).toBe('running');

    r.bus.emit({ type: 'spec_changed', commit: c2, summary: 'two', chatId: 'c' });
    r.bus.emit({ type: 'spec_changed', commit: c3, summary: 'three', chatId: 'c' });
    r.bus.emit({ type: 'spec_changed', commit: c4, summary: 'four', chatId: 'c' });
    r.bus.emit({ type: 'spec_changed', commit: c4, summary: 'four', chatId: 'c' }); // duplicate
    expect(r.q.listBuilds().map((b) => [b.specCommit, b.status])).toEqual([
      [c1, 'running'],
      [c2, 'stale'],
      [c3, 'stale'],
      [c4, 'queued'],
    ]);

    let idle = false;
    void build.idle().then(() => (idle = true));
    gates[0]!.resolve();
    await new Promise((res) => setTimeout(res, 50));
    // Build 1 would have passed (score 1) but its commit is no longer the newest.
    expect(r.q.getBuild(1)).toMatchObject({ status: 'stale', previewUrl: null });
    expect(existsSync(join(r.previewDir, 'index.html'))).toBe(false);
    expect(idle).toBe(false);
    expect(r.q.getBuild(4)!.status).toBe('running');

    gates[1]!.resolve();
    await build.idle();
    expect(maxActive).toBe(1);
    expect(calls).toBe(2);
    expect(r.q.listBuilds().map((b) => b.status)).toEqual(['stale', 'stale', 'stale', 'passed']);
    expect(r.events.map((e) => (e.type === 'build_finished' ? `${e.type}:${e.buildId}:${e.status}` : `${e.type}:${'buildId' in e ? e.buildId : ''}`))).toEqual([
      'build_started:1',
      'build_finished:1:stale',
      'build_started:4',
      'build_finished:4:passed',
    ]);
    expect(finished(r.events)[0]).toMatchObject({ previewUrl: null, summary: 'one' });
    expect(finished(r.events)[1]).toMatchObject({ previewUrl: 'https://preview.example.test', summary: 'four' });
    expect(readFileSync(join(r.previewDir, 'index.html'), 'utf8')).toContain('build-2');
  });

  it('is not made stale by its own commits or by a repeat of its own commit', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    const gate = deferred();
    const coder: Coder = {
      async run({ productDir }) {
        writeFileSync(join(productDir, 'app.txt'), 'x');
        await gate.promise;
        return { summary: '' };
      },
    };
    const validator: Validator = { validate: async () => ({ report: report([]), distDir: fakeDist() }) };
    const build = r.start({ coder, validator });
    r.bus.emit({ type: 'spec_changed', commit, summary: 's', chatId: 'c' });
    r.bus.emit({ type: 'spec_changed', commit, summary: 's', chatId: 'c' });
    gate.resolve();
    await build.idle();
    expect(git(r.productDir, 'rev-parse', 'HEAD')).not.toBe(commit);
    expect(r.q.listBuilds().map((b) => b.status)).toEqual(['passed']);
  });

  it('stops polishing a build once it is stale', async () => {
    const r = rig();
    const c1 = initProduct(r.productDir, '# v1\n');
    const c2 = commitSpec(r.productDir, '# v2\n', 'v2');
    const id = r.q.insertScenario({ title: 'Some scenario title', steps: ['A step to do'], expected: 'An expected result' });
    let coderRuns = 0;
    let pass = false;
    let build!: FactoryBuild;
    const coder: Coder = {
      async run() {
        if (++coderRuns === 1) build.enqueue(c2, { chatId: 'c', summary: 'v2' });
        return { summary: '' };
      },
    };
    const validator: Validator = {
      async validate() {
        const out = { report: report([[id, pass, 'Saw something.']]), distDir: fakeDist() };
        pass = true;
        return out;
      },
    };
    build = r.start({ coder, validator });
    build.enqueue(c1, { chatId: 'c', summary: 'v1' });
    await build.idle();
    expect(coderRuns).toBe(2); // one round for the stale build, one for the new one
    expect(finished(r.events).map((e) => [e.buildId, e.status, e.score])).toEqual([
      [1, 'stale', 0],
      [2, 'passed', 1],
    ]);
  });

  it('turns new ASSUMPTIONS.md lines into assumed decisions and announces them once', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    writeFileSync(join(r.productDir, 'ASSUMPTIONS.md'), '# Assumptions\n- Old question? | a / b | a\n');
    r.q.insertDecision({ question: 'Guest mode or login?', options: ['guest', 'login'], chosen: 'guest', status: 'confirmed', source: 'intake' });
    const id = r.q.insertScenario({ title: 'Some scenario title', steps: ['A step to do'], expected: 'An expected result' });
    let round = 0;
    const coder: Coder = {
      async run({ productDir }) {
        round++;
        const file = join(productDir, 'ASSUMPTIONS.md');
        if (round === 1) {
          appendFileSync(file, '- Where do ticked items go? | bottom / disappear | bottom\n');
          appendFileSync(file, '- guest mode or login? | guest / login | guest\n'); // already decided
          appendFileSync(file, '- free text, not an assumption\n');
        } else {
          appendFileSync(file, '- Empty list message? | none / hint | hint\n');
        }
        return { summary: '' };
      },
    };
    const validator: Validator = { validate: async () => ({ report: report([[id, round === 2, 'Saw something.']]), distDir: fakeDist() }) };
    const build = r.start({ coder, validator });
    r.bus.emit({ type: 'spec_changed', commit, summary: 's', chatId: 'chat-9' });
    await build.idle();

    const raised = r.events.filter((e) => e.type === 'decision_raised');
    expect(raised).toEqual([
      { type: 'decision_raised', decisionIds: ['D2'], chatId: 'chat-9' },
      { type: 'decision_raised', decisionIds: ['D3'], chatId: 'chat-9' },
    ]);
    expect(r.q.getDecision('D2')).toMatchObject({
      question: 'Where do ticked items go?',
      options: ['bottom', 'disappear'],
      chosen: 'bottom',
      status: 'assumed',
      source: 'coder',
    });
    expect(r.q.getDecision('D3')).toMatchObject({ question: 'Empty list message?', chosen: 'hint', source: 'coder' });
    expect(r.q.listDecisions()).toHaveLength(3);
    expect(r.q.listDecisionHistory('D2')).toMatchObject([{ action: 'raised', value: 'bottom', actor: 'coder' }]);
    // Announced before the build result.
    expect(r.events.map((e) => e.type)).toEqual(['build_started', 'decision_raised', 'decision_raised', 'build_finished']);
  });

  it('idle() resolves when nothing is going on, and after stop()', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, '# Spec\n');
    let sawAbort = false;
    const coder: Coder = {
      run: ({ signal }) =>
        new Promise((_, reject) => {
          signal.addEventListener('abort', () => {
            sawAbort = true;
            reject(new Error('agent aborted'));
          });
        }),
    };
    const build = r.start({ coder, validator: { validate: async () => ({ report: report([]), distDir: fakeDist() }) } });
    await build.idle();
    build.enqueue(commit, { chatId: 'c' });
    const idle = build.idle();
    await build.stop();
    await idle;
    expect(sawAbort).toBe(true);
    expect(r.q.getBuild(1)!.status).toBe('failed');
    // Shutdown is not announced as a failed build.
    expect(finished(r.events)).toEqual([]);
    build.enqueue(commit);
    expect(r.q.listBuilds()).toHaveLength(1);
    await build.idle();
  });

  it('closes builds a dead process left open', () => {
    const r = rig();
    initProduct(r.productDir, '# Spec\n');
    const a = r.q.insertBuild({ specCommit: 'aaa', status: 'running' });
    const b = r.q.insertBuild({ specCommit: 'bbb', status: 'queued' });
    r.start({ coder: { run: async () => ({ summary: '' }) }, validator: { validate: async () => ({ report: report([]), distDir: null }) } });
    expect(r.q.getBuild(a)!.status).toBe('failed');
    expect(r.q.getBuild(b)!.status).toBe('stale');
  });
});

// ---------- real validator pipeline with a fake browser agent ----------

const LOCKFILE = JSON.stringify({ name: 'counter', version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name: 'counter', version: '1.0.0' } } }, null, 2);
const PACKAGE_JSON = JSON.stringify({ name: 'counter', version: '1.0.0', private: true, scripts: { build: 'node build.mjs' } }, null, 2);
const BUILD_MJS = `import { cpSync, mkdirSync, rmSync } from 'node:fs';
rmSync('dist', { recursive: true, force: true });
mkdirSync('dist');
for (const f of ['index.html', 'app.js']) cpSync(f, 'dist/' + f);
`;

/** Writes a dependency-free static counter app whose "build" copies files to dist/. */
function writeCounterApp(productDir: string, withReset: boolean): void {
  writeFileSync(join(productDir, 'package.json'), PACKAGE_JSON + '\n');
  writeFileSync(join(productDir, 'package-lock.json'), LOCKFILE + '\n');
  writeFileSync(join(productDir, 'build.mjs'), BUILD_MJS);
  writeFileSync(
    join(productDir, 'index.html'),
    `<!doctype html><html><head><meta name="viewport" content="width=device-width"><title>Counter</title></head><body>
<output id="count">0</output>
<button id="inc">+</button>
${withReset ? '<button id="reset">Reset</button>' : ''}
<script src="app.js"></script></body></html>
`,
  );
  writeFileSync(
    join(productDir, 'app.js'),
    `const out = document.getElementById('count');
let n = Number(localStorage.getItem('count') || 0);
const render = () => { out.textContent = String(n); localStorage.setItem('count', String(n)); };
document.getElementById('inc').addEventListener('click', () => { n += 1; render(); });
${withReset ? "document.getElementById('reset').addEventListener('click', () => { n = 0; render(); });" : ''}
render();
`,
  );
}

/** Loads the served app into a minimal fake DOM, as a stand-in for a browser. */
async function loadApp(url: string) {
  const html = await (await fetch(url)).text();
  const js = await (await fetch(`${url}/app.js`)).text();
  const elements = new Map<string, { textContent: string; handlers: Array<() => void>; addEventListener(t: string, h: () => void): void }>();
  for (const m of html.matchAll(/id="([\w-]+)"/g)) {
    const el = {
      textContent: '',
      handlers: [] as Array<() => void>,
      addEventListener(_t: string, h: () => void) {
        this.handlers.push(h);
      },
    };
    elements.set(m[1]!, el);
  }
  const store = new Map<string, string>();
  const errors: string[] = [];
  try {
    vm.runInNewContext(js, {
      document: { getElementById: (id: string) => elements.get(id) ?? null },
      localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
    });
  } catch (err) {
    errors.push(String(err));
  }
  return {
    errors,
    has: (id: string) => elements.has(id),
    text: (id: string) => elements.get(id)?.textContent ?? '',
    click: (id: string) => elements.get(id)?.handlers.forEach((h) => h()),
  };
}

const COUNTER_SPEC = `# Counter

## Summary
A one-screen counter.

## Requirements
1. The screen shows a number, starting at 0.
2. A "+" button adds 1 to the number.
3. A "Reset" button sets the number back to 0.
4. The number survives a page reload (localStorage).

## Decisions

## Out of scope
Accounts, sharing.
`;

const COUNTER_SCENARIOS = [
  { title: 'Plus button counts up', steps: ['Open the app', 'Tap the + button two times'], expected: 'The number on screen is 2' },
  { title: 'Reset returns the counter to zero', steps: ['Tap the + button two times', 'Tap the Reset button'], expected: 'The number on screen is 0' },
];

describe('validator pipeline (real npm build + static server, fake browser agent)', () => {
  it('retries once on invalid JSON, then fails; always stops the server and removes current.json', async () => {
    const productDir = tmp('product');
    const scenariosDir = tmp('scenarios');
    writeCounterApp(productDir, true);
    const urls: string[] = [];
    const promptsSeen: string[] = [];
    let replies = ['Sure! Here is the report: {"results":[],"score":1,"smokeOk":true}', '{"results":[],"score":1,"smokeOk":true}'];
    const agent: BrowserAgent = async ({ url, prompt, scenariosDir: dir }) => {
      urls.push(url);
      promptsSeen.push(prompt);
      expect((await fetch(url)).status).toBe(200);
      expect(JSON.parse(readFileSync(join(dir, 'current.json'), 'utf8'))).toEqual({ url, scenarios: [] });
      return { text: replies.shift()! };
    };
    const validator = createValidator({ agent });
    const input = { productDir, scenarios: [], scenariosDir, signal: new AbortController().signal };

    const ok = await validator.validate(input);
    expect(ok.report).toEqual({ results: [], score: 1, smokeOk: true });
    expect(ok.distDir).toBe(join(productDir, 'dist'));
    expect(urls).toHaveLength(2);
    expect(promptsSeen[0]).not.toMatch(/rejected/);
    expect(promptsSeen[1]).toMatch(/previous reply was rejected: output is not a single JSON object/);
    expect(existsSync(join(scenariosDir, 'current.json'))).toBe(false);
    await expect(fetch(urls[0]!)).rejects.toThrow();

    replies = ['nope', 'still nope', '{"results":[],"score":1,"smokeOk":true}'];
    await expect(validator.validate(input)).rejects.toThrow(/invalid report twice/);
    expect(replies).toHaveLength(1); // exactly one retry
    await expect(fetch(urls[2]!)).rejects.toThrow();
    expect(existsSync(join(scenariosDir, 'current.json'))).toBe(false);
  });

  it('reports a broken product build as a failed smoke check with the build error', async () => {
    const productDir = tmp('product');
    writeCounterApp(productDir, false);
    writeFileSync(join(productDir, 'build.mjs'), 'console.error("TS2304: Cannot find name counter"); process.exit(2);\n');
    let agentCalls = 0;
    const validator = createValidator({ agent: async () => (agentCalls++, { text: '{}' }) });
    const out = await validator.validate({
      productDir,
      scenarios: [{ id: 7, ...COUNTER_SCENARIOS[0]! }],
      scenariosDir: tmp('scenarios'),
      signal: new AbortController().signal,
    });
    expect(agentCalls).toBe(0);
    expect(out.distDir).toBeNull();
    expect(out.report).toMatchObject({ score: 0, smokeOk: false });
    expect(out.report.results).toEqual([{ scenarioId: 7, pass: false, observed: 'The app could not be built, so nothing could be tested.' }]);
    expect(out.buildError).toMatch(/`npm run build` failed: [\s\S]*TS2304/);
  });
});

// ---------- the brief's test: counter app, two scenarios, passes within 3 rounds ----------

describe('counter app build loop', () => {
  it('deterministic: fails one scenario in round 1, is fixed from observed feedback alone, ends passed', async () => {
    const r = rig();
    const commit = initProduct(r.productDir, COUNTER_SPEC);
    const ids = COUNTER_SCENARIOS.map((s) => r.q.insertScenario(s));

    // Scripted coder. It sees only the prompt and the product directory.
    const prompts: string[] = [];
    const coder: Coder = {
      async run({ prompt, productDir }) {
        prompts.push(prompt);
        expect(readFileSync(join(productDir, 'SPEC.md'), 'utf8')).toContain('# Counter');
        const toldAboutReset = /no element with id "reset"/i.test(prompt);
        writeCounterApp(productDir, toldAboutReset);
        if (prompts.length === 1) {
          appendFileSync(join(productDir, 'ASSUMPTIONS.md'), '- Can the number go below zero? | yes / no | no\n');
        }
        return { summary: toldAboutReset ? 'added reset' : 'first version' };
      },
    };

    // Scripted "browser agent": reads current.json like the real one, drives the served app.
    const agentPrompts: string[] = [];
    const agent: BrowserAgent = async ({ url, scenariosDir, prompt }) => {
      agentPrompts.push(prompt);
      const file = JSON.parse(readFileSync(join(scenariosDir, 'current.json'), 'utf8')) as { url: string; scenarios: ScenarioInput[] };
      expect(file.url).toBe(url);
      expect(file.scenarios.map((s) => s.title)).toEqual(COUNTER_SCENARIOS.map((s) => s.title));
      const smoke = await loadApp(url);

      const a = await loadApp(url);
      a.click('inc');
      a.click('inc');
      const first = { scenarioId: file.scenarios[0]!.id, pass: a.text('count') === '2', observed: `After two taps on the plus control the display read ${a.text('count')}.` };

      const b = await loadApp(url);
      b.click('inc');
      b.click('inc');
      let second;
      if (!b.has('reset')) {
        second = { scenarioId: file.scenarios[1]!.id, pass: false, observed: `There is no element with id "reset" on the page; the display still read ${b.text('count')}.` };
      } else {
        b.click('reset');
        second = { scenarioId: file.scenarios[1]!.id, pass: b.text('count') === '0', observed: `After using the reset control the display read ${b.text('count')}.` };
      }
      const results = [first, second];
      return {
        text: JSON.stringify({ results, score: results.filter((x) => x.pass).length / results.length, smokeOk: smoke.errors.length === 0 && smoke.has('count') }),
      };
    };

    const build = r.start({ coder, validator: createValidator({ agent }) });
    r.bus.emit({ type: 'spec_changed', commit, summary: 'Counter with reset', chatId: 'group-1' });
    await build.idle();

    // Ends passed within 3 rounds (here: exactly 2).
    const row = r.q.latestBuild()!;
    expect(row.status).toBe('passed');
    expect(row.round).toBe(2);
    expect(row.round).toBeLessThanOrEqual(3);
    expect(row.score).toBe(1);
    expect(row.report!.results.map((x) => [x.scenarioId, x.pass])).toEqual(ids.map((id) => [id, true]));
    expect(finished(r.events)).toEqual([
      {
        type: 'build_finished',
        buildId: row.id,
        status: 'passed',
        score: 1,
        previewUrl: 'https://preview.example.test',
        failures: [],
        summary: 'Counter with reset',
        chatId: 'group-1',
      },
    ]);

    // preview/current/index.html exists (temp preview dir) and is the fixed build.
    expect(existsSync(join(r.previewDir, 'index.html'))).toBe(true);
    expect(readFileSync(join(r.previewDir, 'index.html'), 'utf8')).toContain('id="reset"');
    const served = await loadApp(`http://127.0.0.1:${build.previewPort()}`);
    served.click('inc');
    served.click('reset');
    expect(served.text('count')).toBe('0');

    // Round 2 was driven by the observed string only.
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain('- There is no element with id "reset" on the page; the display still read 2.');
    expect(prompts[1]).not.toContain('After two taps'); // passing results are not forwarded

    // "A grep of the coder prompts built during a run shows no scenario text."
    const logged = readdirSync(r.promptLogDir).sort();
    expect(logged).toEqual([`build-${row.id}-round-1.txt`, `build-${row.id}-round-2.txt`]);
    const haystacks = [...prompts, ...logged.map((f) => readFileSync(join(r.promptLogDir, f), 'utf8'))];
    for (const text of haystacks) {
      for (const needle of scenarioStrings(COUNTER_SCENARIOS)) expect(text.toLowerCase()).not.toContain(needle.toLowerCase());
    }
    // The validator agent, by contrast, is pointed at the scenario file.
    expect(agentPrompts[0]).toContain('./current.json');
    // Nothing about scenarios was left in the product repo or the scenarios dir.
    expect(existsSync(join(r.scenariosDir, 'current.json'))).toBe(false);
    const tracked = git(r.productDir, 'ls-files').split('\n');
    expect(tracked).toEqual(expect.arrayContaining(['SPEC.md', 'ASSUMPTIONS.md', 'app.js', 'index.html', '.gitignore']));
    expect(tracked.some((f) => f.startsWith('dist/') || f.startsWith('node_modules/'))).toBe(false);
    expect(git(r.productDir, 'log', '--format=%s')).toBe(`Build ${row.id} round 2\nBuild ${row.id} round 1\nInitial spec (events 1)`);

    // The coder's assumption became a decision.
    expect(r.q.listDecisions()).toMatchObject([{ id: 'D1', question: 'Can the number go below zero?', chosen: 'no', status: 'assumed', source: 'coder' }]);
    expect(r.events.filter((e) => e.type === 'decision_raised')).toEqual([{ type: 'decision_raised', decisionIds: ['D1'], chatId: 'group-1' }]);
  }, 120_000);

  /**
   * The brief's test with the real agents. Needs a logged-in `claude` CLI (or
   * CODER_ANTHROPIC_API_KEY), network, a browser for the Playwright MCP server, and on
   * Linux bubblewrap + socat (or CODER_SANDBOX=off). Run with RUN_AGENT_TESTS=1.
   *
   * The spec deliberately says nothing about a reset control; the second scenario
   * needs one, so it fails until the coder adds it from the observed feedback.
   */
  it.skipIf(process.env['RUN_AGENT_TESTS'] !== '1')(
    'real agents: ends passed within 3 rounds and publishes the preview',
    async () => {
      const r = rig();
      const spec = COUNTER_SPEC.replace('3. A "Reset" button sets the number back to 0.\n', '').replace('4. The number', '3. The number');
      const commit = initProduct(r.productDir, spec);
      for (const s of COUNTER_SCENARIOS) r.q.insertScenario(s);
      const build = r.start({}); // real coder, real validator
      r.bus.emit({ type: 'spec_changed', commit, summary: 'Counter', chatId: 'group-1' });
      await build.idle();

      const row = r.q.latestBuild()!;
      expect(finished(r.events)[0]?.failures ?? []).toEqual([]);
      expect(row.status).toBe('passed');
      expect(row.round).toBeLessThanOrEqual(3);
      expect(existsSync(join(r.previewDir, 'index.html'))).toBe(true);
      const logged = readdirSync(r.promptLogDir);
      expect(logged.length).toBeGreaterThan(0);
      for (const f of logged) {
        const text = readFileSync(join(r.promptLogDir, f), 'utf8').toLowerCase();
        for (const needle of scenarioStrings(COUNTER_SCENARIOS)) expect(text).not.toContain(needle.toLowerCase());
      }
    },
    100 * 60_000,
  );
});
