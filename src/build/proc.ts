import { spawn } from 'node:child_process';
import { FACTORY_ENV_KEYS } from '../config.js';

/**
 * Env var names that are not in FACTORY_ENV_KEYS but still must not leak: the
 * coder/validator credential overrides read by `agentAuthEnv` (the value is passed on
 * under its standard name, never under these).
 */
const EXTRA_STRIPPED_KEYS = ['CODER_ANTHROPIC_API_KEY', 'CODER_CLAUDE_CODE_OAUTH_TOKEN'];

/** A copy of `env` without factory config and secrets (FACTORY.md section 7). */
export function childEnv(
  env: Record<string, string | undefined> = process.env,
  extra: Record<string, string> = {},
): Record<string, string> {
  const strip = new Set<string>([...FACTORY_ENV_KEYS, ...EXTRA_STRIPPED_KEYS]);
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined || strip.has(k)) continue;
    out[k] = v;
  }
  return { ...out, ...extra };
}

/**
 * Credentials for the headless agents. The factory's own ANTHROPIC_API_KEY is never
 * passed on. In order:
 *  1. CODER_ANTHROPIC_API_KEY, handed to the child as ANTHROPIC_API_KEY;
 *  2. CODER_CLAUDE_CODE_OAUTH_TOKEN, handed to the child as CLAUDE_CODE_OAUTH_TOKEN;
 *  3. nothing: the CLI uses its own login (`claude` /login, or a CLAUDE_CODE_OAUTH_TOKEN
 *     already in the environment, which is not a factory variable and passes through).
 */
/** True when the agents will have some way to sign in: a factory credential, or one already in the environment. */
export function hasAgentCredentials(env: Record<string, string | undefined> = process.env): boolean {
  return ['CODER_ANTHROPIC_API_KEY', 'CODER_CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'].some((k) => Boolean(env[k]?.trim()));
}

export function agentAuthEnv(env: Record<string, string | undefined> = process.env): Record<string, string> {
  const key = env['CODER_ANTHROPIC_API_KEY']?.trim();
  if (key) return { ANTHROPIC_API_KEY: key };
  const token = env['CODER_CLAUDE_CODE_OAUTH_TOKEN']?.trim();
  if (token) return { CLAUDE_CODE_OAUTH_TOKEN: token };
  return {};
}

export interface ProductEnvOptions {
  /** Directory with the product's `node`, put first on PATH. */
  nodeBin: string;
  /**
   * HOME for anything that runs product code (the agents, pnpm, Playwright). A separate
   * home keeps caches and agent sessions apart from the factory's, and keeps the
   * factory's `gh` login out of the default places tools look. It is not a security
   * boundary: an unsandboxed process can still read absolute paths.
   */
  home: string;
}

/** `childEnv` plus the product toolchain, a separate HOME and `CI=1`. */
export function productEnv(o: ProductEnvOptions, extra: Record<string, string> = {}): Record<string, string> {
  const base = childEnv();
  return {
    ...base,
    PATH: `${o.nodeBin}:${base['PATH'] ?? '/usr/local/bin:/usr/bin:/bin'}`,
    HOME: o.home,
    XDG_CONFIG_HOME: `${o.home}/.config`,
    XDG_CACHE_HOME: `${o.home}/.cache`,
    XDG_DATA_HOME: `${o.home}/.local/share`,
    // Picnic's Playwright config reuses a server already on its port unless CI is set.
    // On a shared box that server could be someone else's app.
    CI: '1',
    ...extra,
  };
}

export interface RunOptions {
  cwd: string;
  env: Record<string, string>;
  /** Written to the child's stdin, which is then closed. */
  stdin?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  /** Cap on captured stdout/stderr, each. Older output is dropped. */
  maxOutputBytes?: number;
  /** Called with each complete stdout line as it arrives. */
  onStdoutLine?: (line: string) => void;
  /** Called with the child's PID once it has started. */
  onSpawn?: (pid: number) => void;
}

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  aborted: boolean;
}

const KILL_GRACE_MS = 5_000;

/**
 * Runs a command to completion. Never rejects: spawn errors come back as code null with
 * the message in stderr. The child gets its own process group so that a timeout or an
 * abort kills everything it started (npm, dev servers, browsers).
 */
export function run(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  const max = opts.maxOutputBytes ?? 4 * 1024 * 1024;
  return new Promise((resolve) => {
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: '', stderr: 'aborted before start', timedOut: false, aborted: true });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let done = false;

    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });

    if (child.pid !== undefined) opts.onSpawn?.(child.pid);

    const killGroup = (sig: NodeJS.Signals) => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, sig);
      } catch {
        try {
          child.kill(sig);
        } catch {
          /* already gone */
        }
      }
    };
    let graceTimer: NodeJS.Timeout | undefined;
    const terminate = () => {
      killGroup('SIGTERM');
      graceTimer = setTimeout(() => killGroup('SIGKILL'), KILL_GRACE_MS);
      graceTimer.unref();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, opts.timeoutMs);
    const onAbort = () => {
      aborted = true;
      terminate();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      // Anything the child left running in its group goes with it.
      killGroup('SIGKILL');
      if (graceTimer) clearTimeout(graceTimer);
      resolve({ code, stdout, stderr, timedOut, aborted });
    };

    const keepTail = (buf: string, chunk: Buffer) => {
      const next = buf + chunk.toString('utf8');
      return next.length > max ? next.slice(next.length - max) : next;
    };
    let partial = '';
    child.stdout.on('data', (c: Buffer) => {
      stdout = keepTail(stdout, c);
      if (!opts.onStdoutLine) return;
      partial += c.toString('utf8');
      const lines = partial.split('\n');
      partial = lines.pop() ?? '';
      for (const line of lines) if (line.trim()) opts.onStdoutLine(line);
    });
    child.stderr.on('data', (c: Buffer) => (stderr = keepTail(stderr, c)));
    child.on('error', (err) => {
      stderr += `\n[spawn error] ${err.message}`;
      finish(null);
    });
    child.on('close', (code) => finish(code));

    child.stdin.on('error', () => {
      /* child exited before reading stdin */
    });
    child.stdin.end(opts.stdin ?? '');
  });
}

/** Last `n` characters of a string, on a line boundary where possible. */
export function tail(text: string, n: number): string {
  const t = text.trim();
  if (t.length <= n) return t;
  const cut = t.slice(t.length - n);
  const nl = cut.indexOf('\n');
  return nl >= 0 && nl < 200 ? cut.slice(nl + 1) : cut;
}
