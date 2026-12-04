type Env = Record<string, string | undefined>;

export type CeoMode = 'act' | 'observe';

export interface CeoConfig {
  /** `act` (default): may change the factory's code and restart it. `observe`: report only. */
  mode: CeoMode;
  /** How often it considers a look, in ms. It only calls the model if something happened. */
  intervalMs: number;
  /** How often it polls /api/status for finished jobs, in ms. */
  pollMs: number;
  /** After a job finishes, wait this long before looking (reports and logs settle). */
  settleMs: number;
  /** At most one code change (attempt) per this many ms. */
  minChangeIntervalMs: number;
  timeoutMs: number;
  /** For the tsc and vitest checks on its change. */
  checksTimeoutMs: number;
  model: string;
  /** `git commit --author` for its changes. */
  author: string;
}

const num = (env: Env, key: string, fallback: number) => {
  const raw = env[key]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`Config: ${key} must be a positive number, got "${raw}"`);
  return n;
};

export const CEO_ENV_KEYS = ['CEO_MODE', 'CEO_INTERVAL_MS', 'CEO_POLL_MS', 'CEO_SETTLE_MS', 'CEO_MIN_CHANGE_INTERVAL_MS', 'CEO_TIMEOUT_MS', 'CEO_CHECKS_TIMEOUT_MS', 'CEO_MODEL', 'CEO_GIT_AUTHOR', 'FACTORY_SUPERVISED'] as const;

export function loadCeoConfig(env: Env = process.env): CeoConfig {
  const mode = env['CEO_MODE']?.trim() || 'act';
  if (mode !== 'act' && mode !== 'observe') throw new Error(`Config: CEO_MODE must be "act" or "observe", got "${mode}"`);
  const min = 60_000;
  return {
    mode,
    intervalMs: num(env, 'CEO_INTERVAL_MS', 15 * min),
    pollMs: num(env, 'CEO_POLL_MS', 30_000),
    settleMs: num(env, 'CEO_SETTLE_MS', 30_000),
    minChangeIntervalMs: num(env, 'CEO_MIN_CHANGE_INTERVAL_MS', 60 * min),
    timeoutMs: num(env, 'CEO_TIMEOUT_MS', 30 * min),
    checksTimeoutMs: num(env, 'CEO_CHECKS_TIMEOUT_MS', 10 * min),
    model: env['CEO_MODEL']?.trim() ?? '',
    author: env['CEO_GIT_AUTHOR']?.trim() || 'Guy Bennett-Jones <11245548+Voxoff@users.noreply.github.com>',
  };
}
