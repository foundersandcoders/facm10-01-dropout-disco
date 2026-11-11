import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { Bus, BuildQueue } from '../types.js';
import { createClaudeCoder, defaultDenyDirs, type SandboxMode } from './coder.js';
import { commitSubject } from './git.js';
import { runBuildLoop } from './loop.js';
import { createPreview } from './preview.js';
import { createQueue } from './queue.js';
import { createClaudeBrowserAgent, createValidator } from './validator.js';
import type { Coder, Logger, Validator } from './types.js';

export type { Coder, CoderInput, CoderResult, Validator, ValidatorInput, ValidatorOutput, ScenarioInput, Logger } from './types.js';
export { buildCoderPrompt, createClaudeCoder, coderArgs, coderSettings } from './coder.js';
export { createValidator, createClaudeBrowserAgent, parseValidatorReport, type BrowserAgent } from './validator.js';

/** The factory repo root (two levels above src/build/). */
export const FACTORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

export interface BuildQueueDeps {
  config: Config;
  q: Queries;
  bus: Bus;
  /** Default: the Claude Code CLI, headless, confined to `config.productDir`. */
  coder?: Coder;
  /** Default: npm ci + build, static server, Claude Code CLI with the Playwright MCP server. */
  validator?: Validator;
  /** Default `<factory root>/scenarios`. */
  scenariosDir?: string;
  /** Default `<factory root>/preview/current`. */
  previewDir?: string;
  /** Default `config.previewPort`. 0 picks a free port (tests). */
  previewPort?: number;
  /** Where coder prompts are logged. Default `<factory root>/preview/coder-prompts`; null disables. */
  promptLogDir?: string | null;
  log?: Logger;
}

export type FactoryBuild = BuildQueue & {
  /** `enqueue` also accepts where to report; plain `enqueue(commit)` uses the last chat seen. */
  enqueue(specCommit: string, meta?: { chatId?: string; summary?: string }): void;
  /** Shuts the preview server, kills any running agent/build children, refuses new builds. */
  stop(): Promise<void>;
  /** Port the preview server is bound to, or null if it is not up. */
  previewPort(): number | null;
  /** Resolves when the preview server's first listen attempt is over. */
  ready(): Promise<void>;
};

/**
 * Wires queue -> loop -> (coder, assumptions, validator) -> preview and subscribes to
 * `spec_changed`. Environment read directly here (none of it is a factory secret):
 *   CODER_SANDBOX=off      run the coder without the OS sandbox (weaker; see coder.ts)
 *   CODER_MODEL            model for the coder agent
 *   VALIDATOR_MODEL        model for the validator agent
 *   CODER_ANTHROPIC_API_KEY / CODER_CLAUDE_CODE_OAUTH_TOKEN   agent credentials (proc.ts)
 */
export function createBuildQueue(deps: BuildQueueDeps): FactoryBuild {
  const { config, q, bus } = deps;
  const log: Logger = deps.log ?? ((m) => console.log(m));
  const scenariosDir = resolve(deps.scenariosDir ?? join(FACTORY_ROOT, 'scenarios'));
  const previewDir = resolve(deps.previewDir ?? join(FACTORY_ROOT, 'preview', 'current'));
  const promptLogDir =
    deps.promptLogDir === null ? undefined : resolve(deps.promptLogDir ?? join(FACTORY_ROOT, 'preview', 'coder-prompts'));

  const sandbox: SandboxMode = process.env['CODER_SANDBOX']?.trim().toLowerCase() === 'off' ? 'off' : 'required';
  const coder =
    deps.coder ??
    createClaudeCoder({
      denyDirs: defaultDenyDirs(FACTORY_ROOT, scenariosDir, previewDir),
      sandbox,
      model: process.env['CODER_MODEL']?.trim() || undefined,
    });
  const validator =
    deps.validator ??
    createValidator({
      agent: createClaudeBrowserAgent({ model: process.env['VALIDATOR_MODEL']?.trim() || undefined }),
      log,
    });

  const preview = createPreview({ previewDir, port: deps.previewPort ?? config.previewPort, log });

  const queue = createQueue({
    q,
    bus,
    previewUrl: config.previewUrl,
    commitSubject: (commit) => commitSubject(config.productDir, commit),
    log,
    runBuild: (run) =>
      runBuildLoop(
        { config, q, bus, coder, validator, publish: (dist) => preview.publish(dist), scenariosDir, promptLogDir, log },
        run,
      ),
  });

  return {
    enqueue: queue.enqueue,
    idle: queue.idle,
    previewPort: preview.port,
    ready: preview.ready,
    async stop() {
      await queue.stop();
      await preview.stop();
    },
  };
}
