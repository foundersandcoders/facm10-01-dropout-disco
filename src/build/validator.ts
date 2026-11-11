import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ScenarioResult, ValidatorReport } from '../types.js';
import { runAgent } from './agent.js';
import { serveStatic } from './preview.js';
import { childEnv, run, tail } from './proc.js';
import type { Logger, ScenarioInput, Validator } from './types.js';

export const SCENARIO_FILE = 'current.json';
export const VALIDATOR_AGENT_TIMEOUT_MS = 15 * 60_000;
const NPM_TIMEOUT_MS = 10 * 60_000;
/** Pinned; checked with `npx @playwright/mcp@0.0.85 --help`. */
export const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.85';

// ---------- Report parsing ----------

export class InvalidReportError extends Error {}

function fail(msg: string): never {
  throw new InvalidReportError(msg);
}

/**
 * Strict check of a parsed value against `ValidatorReport`: exactly the expected
 * shape, one result per active scenario, no unknown or repeated scenario ids.
 */
export function checkValidatorReport(value: unknown, scenarioIds: number[]): ValidatorReport {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('report is not a JSON object');
  const o = value as Record<string, unknown>;
  if (!Array.isArray(o['results'])) fail('"results" must be an array');
  if (typeof o['score'] !== 'number' || !Number.isFinite(o['score']) || o['score'] < 0 || o['score'] > 1) {
    fail('"score" must be a number between 0 and 1');
  }
  if (typeof o['smokeOk'] !== 'boolean') fail('"smokeOk" must be a boolean');
  const wanted = new Set(scenarioIds);
  const seen = new Set<number>();
  const results: ScenarioResult[] = (o['results'] as unknown[]).map((raw, i) => {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) fail(`results[${i}] is not an object`);
    const r = raw as Record<string, unknown>;
    const id = r['scenarioId'];
    if (typeof id !== 'number' || !Number.isInteger(id)) fail(`results[${i}].scenarioId must be an integer`);
    if (typeof r['pass'] !== 'boolean') fail(`results[${i}].pass must be a boolean`);
    if (typeof r['observed'] !== 'string') fail(`results[${i}].observed must be a string`);
    if (!wanted.has(id)) fail(`results[${i}].scenarioId ${id} is not an active scenario`);
    if (seen.has(id)) fail(`scenario ${id} appears twice`);
    seen.add(id);
    return { scenarioId: id, pass: r['pass'], observed: r['observed'] };
  });
  for (const id of scenarioIds) if (!seen.has(id)) fail(`no result for scenario ${id}`);
  return { results, score: o['score'], smokeOk: o['smokeOk'] };
}

/**
 * Parses the agent's text output. The whole output must be one JSON object; the only
 * tolerated wrapping is a single Markdown code fence.
 */
export function parseValidatorReport(text: string, scenarioIds: number[]): ValidatorReport {
  let body = text.trim();
  const fenced = /^```(?:json)?\s*\n([\s\S]*?)\n```$/.exec(body);
  if (fenced?.[1] !== undefined) body = fenced[1].trim();
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    fail('output is not a single JSON object');
  }
  return checkValidatorReport(value, scenarioIds);
}

/**
 * The factory does not trust the agent's arithmetic: score is recomputed as
 * passed / total. With no scenarios the score is 1 if the smoke check passed, else 0.
 * A failed smoke check scores 0 whatever the scenario results say.
 */
export function normalizeReport(report: ValidatorReport): ValidatorReport {
  const total = report.results.length;
  const passed = report.results.filter((r) => r.pass).length;
  const score = !report.smokeOk ? 0 : total === 0 ? 1 : passed / total;
  return { results: report.results, score, smokeOk: report.smokeOk };
}

// ---------- Browser agent ----------

export interface BrowserAgentInput {
  /** Base URL of the served build. */
  url: string;
  scenariosDir: string;
  scenarios: ScenarioInput[];
  prompt: string;
  signal: AbortSignal;
}

/**
 * The second headless agent. Returns either the report object (structured output) or
 * the raw text it printed; both go through the same strict check.
 */
export type BrowserAgent = (input: BrowserAgentInput) => Promise<{ text: string; structured?: unknown }>;

export const REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['results', 'score', 'smokeOk'],
  properties: {
    results: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['scenarioId', 'pass', 'observed'],
        properties: {
          scenarioId: { type: 'integer' },
          pass: { type: 'boolean' },
          observed: { type: 'string' },
        },
      },
    },
    score: { type: 'number' },
    smokeOk: { type: 'boolean' },
  },
} as const;

export function buildValidatorPrompt(url: string, scenarioCount: number, retryReason?: string): string {
  const lines = [
    `You are testing a mobile-first web app served at ${url}. Use the browser tools. Never open any other site.`,
    '',
    'Smoke check first: open the URL, confirm the page renders real content (not a blank page or an error page) and that the browser console shows no errors. That decides `smokeOk`.',
    '',
  ];
  if (scenarioCount > 0) {
    lines.push(
      `Then read ./${SCENARIO_FILE} in the current directory. It holds ${scenarioCount} scenario(s), each with an id, a title, steps and one expected result.`,
      'For each scenario: reload the app and clear its localStorage so you start fresh, perform the steps exactly as a real user would (click and type through the UI only; never set state with scripts), then compare what the page shows with the expected result. Be strict: if a step cannot be performed, or the result differs, the scenario fails.',
      '',
      'For every scenario write `observed`: one or two plain sentences saying what the app actually did and showed, in your own words, from the point of view of a user describing a bug. `observed` is forwarded to a developer who must never see the scenarios, so do NOT quote or paraphrase the scenario title, its steps or its expected result, and do not say what was "expected". Describe only the behaviour you saw, for example: "After two taps on the plus button the number stayed at 1."',
      '',
    );
  } else {
    lines.push('There are no scenarios. Do only the smoke check and return an empty `results` array.', '');
  }
  lines.push(
    'Reply with exactly one JSON object and nothing else, no prose and no code fence:',
    '{"results":[{"scenarioId":<id>,"pass":<true|false>,"observed":"<what happened>"}],"score":<passed / total, or 1 if there are no scenarios and the smoke check passed>,"smokeOk":<true|false>}',
    'Include one entry in `results` for every scenario id, and no others.',
  );
  if (retryReason) {
    lines.push('', `Your previous reply was rejected: ${retryReason}. Reply again with only the JSON object.`);
  }
  return lines.join('\n') + '\n';
}

export interface ClaudeBrowserAgentOptions {
  model?: string;
  timeoutMs?: number;
  bin?: string;
  /** Override the MCP server command, e.g. to add `--no-sandbox` or `--browser firefox`. */
  mcpCommand?: { command: string; args: string[] };
}

/** Arguments for the validator agent (after the base print-mode flags). */
export function browserAgentArgs(url: string, o: ClaudeBrowserAgentOptions = {}): string[] {
  const mcp = o.mcpCommand ?? {
    command: 'npx',
    args: ['-y', PLAYWRIGHT_MCP, '--headless', '--isolated', '--mobile', '--allowed-origins', new URL(url).origin],
  };
  const args = [
    // Built-in tools: Read only (for current.json). No Bash, no Edit, no web access.
    '--tools',
    'Read',
    '--allowedTools',
    'Read,mcp__playwright',
    '--strict-mcp-config',
    '--mcp-config',
    JSON.stringify({ mcpServers: { playwright: mcp } }),
    '--json-schema',
    JSON.stringify(REPORT_SCHEMA),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

/** The real validator agent: Claude Code CLI + Playwright MCP, cwd = scenarios dir. */
export function createClaudeBrowserAgent(o: ClaudeBrowserAgentOptions = {}): BrowserAgent {
  return async ({ url, scenariosDir, prompt, signal }) => {
    const r = await runAgent({
      cwd: scenariosDir,
      prompt,
      args: browserAgentArgs(url, o),
      timeoutMs: o.timeoutMs ?? VALIDATOR_AGENT_TIMEOUT_MS,
      signal,
      bin: o.bin,
    });
    return { text: r.text, structured: r.structured ?? undefined };
  };
}

// ---------- Validator ----------

export interface ValidatorOptions {
  agent: BrowserAgent;
  log?: Logger;
  /** Build output folder inside the product repo. Default `dist`. */
  distSubdir?: string;
}

function smokeFailure(scenarios: ScenarioInput[], observed: string): ValidatorReport {
  return {
    results: scenarios.map((s) => ({ scenarioId: s.id, pass: false, observed })),
    score: 0,
    smokeOk: false,
  };
}

/**
 * `npm ci && npm run build`, serve `dist/` on a free local port, hand the scenarios to
 * the browser agent, parse its report strictly (one retry), always kill the server.
 *
 * Install/build failure is a normal result (smokeOk false, error text for the coder),
 * not an exception. An agent that cannot produce a valid report twice is an exception.
 */
export function createValidator(opts: ValidatorOptions): Validator {
  const log = opts.log ?? (() => {});
  return {
    async validate({ productDir, scenarios, scenariosDir, signal }) {
      const env = childEnv();
      const npm = async (args: string[]) => run('npm', args, { cwd: productDir, env, timeoutMs: NPM_TIMEOUT_MS, signal });
      const buildFailed = (step: string, r: { stdout: string; stderr: string; timedOut: boolean }) => {
        const detail = r.timedOut ? 'timed out' : tail(`${r.stdout}\n${r.stderr}`, 1500);
        const buildError = `\`${step}\` failed: ${detail}`;
        return { report: smokeFailure(scenarios, 'The app could not be built, so nothing could be tested.'), distDir: null, buildError };
      };

      if (!existsSync(join(productDir, 'package.json'))) {
        return {
          report: smokeFailure(scenarios, 'The app could not be built, so nothing could be tested.'),
          distDir: null,
          buildError: 'There is no package.json in the repository root.',
        };
      }
      // `npm ci` needs a lockfile; a repo without one gets a plain install instead.
      const installArgs = existsSync(join(productDir, 'package-lock.json'))
        ? ['ci', '--no-audit', '--no-fund']
        : ['install', '--no-audit', '--no-fund'];
      const install = await npm(installArgs);
      if (install.aborted) throw new Error('validator aborted');
      if (install.code !== 0) return buildFailed(`npm ${installArgs[0]}`, install);

      const build = await npm(['run', 'build']);
      if (build.aborted) throw new Error('validator aborted');
      if (build.code !== 0) return buildFailed('npm run build', build);

      const distDir = join(productDir, opts.distSubdir ?? 'dist');
      if (!existsSync(join(distDir, 'index.html'))) {
        return {
          report: smokeFailure(scenarios, 'The app could not be built, so nothing could be tested.'),
          distDir: null,
          buildError: '`npm run build` succeeded but did not produce dist/index.html.',
        };
      }

      const server = await serveStatic(distDir, 0);
      const scenarioFile = join(scenariosDir, SCENARIO_FILE);
      try {
        // Written only after the product's own install/build scripts have finished, and
        // removed again below, so coder-authored scripts never run while it exists.
        mkdirSync(scenariosDir, { recursive: true });
        writeFileSync(scenarioFile, JSON.stringify({ url: server.url, scenarios }, null, 2) + '\n');
        const ids = scenarios.map((s) => s.id);

        let lastReason = '';
        for (let attempt = 0; attempt < 2; attempt++) {
          const prompt = buildValidatorPrompt(server.url, scenarios.length, attempt === 0 ? undefined : lastReason);
          const out = await opts.agent({ url: server.url, scenariosDir, scenarios, prompt, signal });
          try {
            const report =
              out.structured !== undefined && out.structured !== null
                ? checkValidatorReport(out.structured, ids)
                : parseValidatorReport(out.text, ids);
            return { report: normalizeReport(report), distDir };
          } catch (err) {
            if (!(err instanceof InvalidReportError)) throw err;
            lastReason = err.message;
            log(`[validator] invalid report (attempt ${attempt + 1}): ${err.message}`);
          }
        }
        throw new Error(`validator returned an invalid report twice: ${lastReason}`);
      } finally {
        rmSync(scenarioFile, { force: true });
        await server.close();
      }
    },
  };
}
