import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { createBuildQueue, type BuildQueueDeps } from './build/index.js';
import { createBus } from './bus.js';
import { createChannel, createIngest } from './channels/index.js';
import type { Config } from './config.js';
import { createQueries, openDb } from './db/index.js';
import { createIntake, type IntakeDeps } from './intake/index.js';
import { createReporter } from './reporter/index.js';

/** Test and demo seams. Production passes none of these. */
export interface FactoryOverrides {
  classifier?: IntakeDeps['classifier'];
  specWriter?: IntakeDeps['specWriter'];
  coder?: BuildQueueDeps['coder'];
  validator?: BuildQueueDeps['validator'];
  scenariosDir?: string;
  previewDir?: string;
  promptLogDir?: string | null;
  /** Fake channel output. Default stdout. */
  write?: (line: string) => void;
  log?: (line: string) => void;
}

/** The product is its own git repo (FACTORY.md section 3). Create it on first run. */
function ensureProductRepo(productDir: string): void {
  mkdirSync(productDir, { recursive: true });
  if (!existsSync(join(productDir, '.git'))) {
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: productDir });
  }
}

/**
 * Wires the modules together. They only meet here; at runtime they talk through the
 * database and the bus (FACTORY.md section 4).
 */
export function createFactory(config: Config, overrides: FactoryOverrides = {}) {
  ensureProductRepo(config.productDir);
  const log = overrides.log ?? ((m: string) => console.error(m));
  const db = openDb(config.dbPath);
  const q = createQueries(db);
  const bus = createBus();

  const intake = createIntake({
    config,
    q,
    bus,
    classifier: overrides.classifier,
    specWriter: overrides.specWriter,
  });
  const buildQueue = createBuildQueue({
    config,
    q,
    bus,
    coder: overrides.coder,
    validator: overrides.validator,
    scenariosDir: overrides.scenariosDir,
    previewDir: overrides.previewDir,
    promptLogDir: overrides.promptLogDir,
    log,
  });
  const channel = createChannel({ config, q, intake, buildQueue, bus, write: overrides.write });
  const reporter = createReporter({ config, q, bus, channel, log });
  channel.attachReporter(reporter);

  let stopped = false;
  return {
    q,
    bus,
    intake,
    buildQueue,
    channel,
    reporter,
    /** Starts the channel. Resolves once it is listening (fake: once replay has begun). */
    async start(): Promise<void> {
      await channel.start(createIngest({ config, q, intake, channelName: channel.name }));
    },
    /** Fake: the transcript has been replayed and everything it caused has been sent. */
    async done(): Promise<void> {
      await channel.done;
      await bus.settled();
      await reporter.drain();
    },
    async stop(): Promise<void> {
      if (stopped) return;
      stopped = true;
      await channel.stop().catch((err) => log(`[factory] channel stop failed: ${String(err)}`));
      intake.stop();
      await buildQueue.stop().catch((err) => log(`[factory] build stop failed: ${String(err)}`));
      await reporter.drain();
      reporter.stop();
      db.close();
    },
  };
}

export type Factory = ReturnType<typeof createFactory>;

/** Human-readable dump of what the factory knows; printed after a fake-channel run. */
export function describeState(factory: Pick<Factory, 'q'>, productDir: string): string {
  const { q } = factory;
  const lines: string[] = ['--- factory state ---'];
  for (const d of q.listDecisions()) {
    lines.push(`${d.id} [${d.status}] ${d.question} -> ${d.chosen}${d.decidedBy ? ` (${d.decidedBy})` : ''}`);
  }
  for (const b of q.listBacklog()) lines.push(`backlog #${b.id} [${b.status}] ${b.text}`);
  for (const s of q.listScenarios()) lines.push(`scenario #${s.id}${s.active ? '' : ' (inactive)'} ${s.title}`);
  for (const b of q.listBuilds()) {
    lines.push(`build #${b.id} [${b.status}] round ${b.round} score ${b.score ?? '-'} spec ${b.specCommit.slice(0, 7)}`);
  }
  let commits = '';
  try {
    commits = execFileSync('git', ['log', '--oneline', '--', 'SPEC.md'], {
      cwd: productDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trimEnd();
  } catch {
    // no commits yet
  }
  lines.push(commits ? `SPEC.md commits (newest first):\n${commits}` : 'SPEC.md commits: none');
  return lines.join('\n');
}
