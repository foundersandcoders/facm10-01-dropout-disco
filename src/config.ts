import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type SandboxMode = 'required' | 'off';

export interface Config {
  /** Product repo on GitHub, owner/name. Its issues are the factory's only input. */
  repo: string;
  /** Where the factory keeps its clone, the agents' home and run logs. Outside /workspace. */
  workDir: string;
  /** Directory holding the `node` the product needs (picnic wants Node 24+). Prepended to PATH for product commands. */
  productNodeBin: string;
  maxRounds: number;
  /** How often the runner looks for work, in ms. */
  pollMs: number;
  coderTimeoutMs: number;
  validatorTimeoutMs: number;
  checksTimeoutMs: number;
  coderModel: string;
  validatorModel: string;
  /** Review → fix rounds per PR before the factory hands it to a person. */
  maxFixRounds: number;
  reviewerTimeoutMs: number;
  fixerTimeoutMs: number;
  reviewerModel: string;
  fixerModel: string;
  sandbox: SandboxMode;
  /** When set, the factory only takes these issues and reviews only their PRs. */
  onlyIssues: number[] | null;
  dashboardHost: string;
  dashboardPort: number;
  /** Overrides the context window used for the dashboard's context bars. */
  contextWindow: number | undefined;
}

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Config: ${key} must be a positive number, got "${raw}"`);
  return n;
}

function str(env: Env, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

/**
 * Every variable the factory reads. None of them is passed to the coder, the validator
 * or the product's own scripts (see `childEnv`).
 */
export const FACTORY_ENV_KEYS = [
  'GITHUB_REPO',
  'FACTORY_WORK_DIR',
  'PRODUCT_NODE_BIN',
  'MAX_ROUNDS',
  'POLL_MS',
  'CODER_TIMEOUT_MS',
  'VALIDATOR_TIMEOUT_MS',
  'CHECKS_TIMEOUT_MS',
  'CODER_MODEL',
  'VALIDATOR_MODEL',
  'CODER_SANDBOX',
  'MAX_FIX_ROUNDS',
  'REVIEWER_TIMEOUT_MS',
  'FIXER_TIMEOUT_MS',
  'REVIEWER_MODEL',
  'FIXER_MODEL',
  'ONLY_ISSUES',
  'DASHBOARD_HOST',
  'DASHBOARD_PORT',
  'CONTEXT_WINDOW',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  // The CEO agent's settings (src/ceo/config.ts) and the supervisor's marker.
  'CEO_MODE',
  'CEO_INTERVAL_MS',
  'CEO_POLL_MS',
  'CEO_SETTLE_MS',
  'CEO_MIN_CHANGE_INTERVAL_MS',
  'CEO_TIMEOUT_MS',
  'CEO_CHECKS_TIMEOUT_MS',
  'CEO_MODEL',
  'CEO_GIT_AUTHOR',
  'FACTORY_SUPERVISED',
] as const;

/** Loads `.env` from the current directory into process.env, if present. Existing vars win. */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

export function loadConfig(env: Env = process.env): Config {
  const sandbox = str(env, 'CODER_SANDBOX', 'required');
  if (sandbox !== 'required' && sandbox !== 'off') {
    throw new Error(`Config: CODER_SANDBOX must be "required" or "off", got "${sandbox}"`);
  }
  const min = 60_000;
  const only = str(env, 'ONLY_ISSUES', '')
    .split(',')
    .map((x) => x.trim().replace(/^#/, ''))
    .filter(Boolean);
  if (only.some((x) => !/^\d+$/.test(x))) throw new Error(`Config: ONLY_ISSUES must be issue numbers, got "${env['ONLY_ISSUES']}"`);
  return {
    repo: str(env, 'GITHUB_REPO', 'things-we-share/picnic'),
    workDir: resolve(str(env, 'FACTORY_WORK_DIR', join(homedir(), 'factory-work'))),
    productNodeBin: resolve(str(env, 'PRODUCT_NODE_BIN', join(homedir(), '.local/opt/node24/bin'))),
    maxRounds: Math.floor(num(env, 'MAX_ROUNDS', 3)),
    pollMs: num(env, 'POLL_MS', min),
    // Tripled from the chat-era factory: picnic issues are much bigger than SPEC.md edits.
    coderTimeoutMs: num(env, 'CODER_TIMEOUT_MS', 45 * min),
    validatorTimeoutMs: num(env, 'VALIDATOR_TIMEOUT_MS', 45 * min),
    checksTimeoutMs: num(env, 'CHECKS_TIMEOUT_MS', 30 * min),
    coderModel: str(env, 'CODER_MODEL', ''),
    validatorModel: str(env, 'VALIDATOR_MODEL', ''),
    maxFixRounds: Math.floor(num(env, 'MAX_FIX_ROUNDS', 3)),
    reviewerTimeoutMs: num(env, 'REVIEWER_TIMEOUT_MS', 30 * min),
    fixerTimeoutMs: num(env, 'FIXER_TIMEOUT_MS', 45 * min),
    reviewerModel: str(env, 'REVIEWER_MODEL', ''),
    fixerModel: str(env, 'FIXER_MODEL', ''),
    sandbox,
    onlyIssues: only.length > 0 ? only.map(Number) : null,
    dashboardHost: str(env, 'DASHBOARD_HOST', '127.0.0.1'),
    dashboardPort: num(env, 'DASHBOARD_PORT', 4870),
    contextWindow: env['CONTEXT_WINDOW']?.trim() ? num(env, 'CONTEXT_WINDOW', 200_000) : undefined,
  };
}
