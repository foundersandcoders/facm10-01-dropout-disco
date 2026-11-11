// End-to-end check of FACTORY.md section 10 through the real wiring (src/factory.ts),
// with the four model-backed parts scripted. The real-model variants live in
// intake.test.ts and build.test.ts and are skipped without credentials.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { createFactory } from '../src/factory.js';
import { scriptedClassifier, scriptedCoder, scriptedSpecWriter, scriptedValidator } from './support/scripted.js';

const dir = mkdtempSync(join(tmpdir(), 'factory-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

it('fake channel + basic.jsonl reaches the section 10 end state', async () => {
  const config = loadConfig({
    CHANNEL: 'fake',
    ALLOWED_SENDERS: 'u1,u2,u3',
    FAKE_SPEED: '1000',
    FAKE_TRANSCRIPT: 'test/transcripts/basic.jsonl',
    DB_PATH: ':memory:',
    PRODUCT_DIR: join(dir, 'product'),
    PREVIEW_PORT: '0',
    PREVIEW_URL: 'http://preview.test',
  });
  const out: string[] = [];
  const coder = scriptedCoder();
  const factory = createFactory(config, {
    classifier: scriptedClassifier,
    specWriter: scriptedSpecWriter,
    coder,
    validator: scriptedValidator(),
    scenariosDir: join(dir, 'scenarios'),
    previewDir: join(dir, 'preview'),
    promptLogDir: null,
    write: (line) => out.push(line),
    log: () => {},
  });
  const { q } = factory;
  try {
    await factory.start();
    await factory.done();

    // Decisions D1 and D2 in the states of basic.expected.md.
    const d1 = q.getDecision('D1')!;
    expect(d1).toMatchObject({ status: 'confirmed', decidedBy: 'Mina' });
    expect(d1.chosen).toMatch(/name/);
    expect(q.listDecisionHistory('D1').map((h) => `${h.action}:${h.actor}`)).toEqual([
      'raised:factory',
      'confirmed:Jo',
      'concern:Mina',
      'corrected:Mina',
    ]);
    const conflict = q.listDecisions().find((d) => d.source === 'conflict')!;
    expect(conflict).toMatchObject({ status: 'confirmed', decidedBy: 'Alex' });
    expect(conflict.chosen).toMatch(/disappear/);

    // One backlog item, one scenario.
    const backlog = q.listBacklog({ status: 'open' });
    expect(backlog).toHaveLength(1);
    expect(backlog[0]!.text).toMatch(/dark mode/i);
    expect(q.listScenarios({ activeOnly: true })).toHaveLength(1);

    // SPEC.md with one commit per spec-changing batch (1, 2, 4, 5; not 3).
    const productDir = config.productDir;
    expect(existsSync(join(productDir, 'SPEC.md'))).toBe(true);
    const specCommits = execFileSync('git', ['log', '--format=%s', '--', 'SPEC.md'], { cwd: productDir, encoding: 'utf8' })
      .trim()
      .split('\n');
    expect(specCommits).toHaveLength(4);
    expect(readFileSync(join(productDir, 'SPEC.md'), 'utf8')).toMatch(/empty item cannot be added/i);

    // One build per spec commit, all scored; the last one needed a second round
    // because the hidden scenario failed first.
    const builds = q.listBuilds();
    expect(builds.map((b) => b.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
    expect(builds.every((b) => b.score === 1)).toBe(true);
    expect(builds.at(-1)!.round).toBe(2);
    expect(existsSync(join(dir, 'preview', 'index.html'))).toBe(true);

    // Rule 9: the coder saw the observed failure, never the scenario itself.
    const prompts = coder.prompts.join('\n');
    expect(prompts).toMatch(/blank row/);
    const scenario = q.listScenarios()[0]!;
    for (const hidden of [scenario.title, scenario.expected, ...scenario.steps]) {
      expect(prompts).not.toContain(hidden);
    }

    // The coder's assumption became an assumed decision and was announced.
    const coderDecision = q.listDecisions().find((d) => d.source === 'coder')!;
    expect(coderDecision).toMatchObject({ status: 'assumed', chosen: 'oldest first' });
    expect(coderDecision.announcedExternalId).not.toBeNull();

    // Outbound messages: printed, and stored as events.
    const text = out.join('\n');
    expect(text).toMatch(/factory: D1: How do people access the shared list\?/);
    expect(text).toMatch(/Alex and Jo disagree on D\d+/);
    expect(text).toMatch(/Build 1 is live: http:\/\/preview\.test/);
    expect(text).toMatch(/Latest build status: passed/);
    const outbound = q.listEvents({ direction: 'out' });
    expect(outbound.length).toBeGreaterThanOrEqual(8);
    expect(q.listEvents({ direction: 'in' }).every((e) => e.processedAt !== null)).toBe(true);
  } finally {
    await factory.stop();
  }
});
