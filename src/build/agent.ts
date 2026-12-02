import { agentAuthEnv, run, tail } from './proc.js';

/**
 * Thin wrapper around the Claude Code CLI in print mode.
 *
 * Flags were checked against `claude --help` (v2.1.323):
 *   -p                          non-interactive, prompt on stdin
 *   --output-format stream-json one JSON event per line (needs --verbose); the last is
 *   --verbose                   { type: "result", is_error, subtype, result, session_id, structured_output? }
 *   --permission-mode dontAsk   anything not pre-allowed is denied instead of prompting
 *   --permission-prompts none   nobody answers prompts; the model is told not to retry
 *   --restricted                ignores user/project/local settings files, confines the
 *                               file tools to the working directory, refuses bypassPermissions
 *   --no-session-persistence    no transcript on disk (unless the caller wants to resume)
 *   --resume <id>               continue an earlier session (needs persistence)
 */
export interface AgentRun {
  cwd: string;
  prompt: string;
  /** Extra CLI arguments (tools, settings, MCP config, schema). */
  args: string[];
  /** Environment for the agent, already stripped of factory config (see `productEnv`). */
  env: Record<string, string>;
  timeoutMs: number;
  signal: AbortSignal;
  /** Keep the session on disk so a later call can resume it. */
  persistSession?: boolean;
  /** Session to continue. Implies `persistSession`. */
  resume?: string;
  /** Binary to run. Default `claude`. */
  bin?: string;
  /** Watches this run, for the dashboard and transcripts. */
  watch?: AgentWatch;
}

/** Follows one agent run: its process, every stream-json event, and how it ended. */
export interface AgentWatch {
  spawned(pid: number, cwd: string): void;
  event(raw: string): void;
  exited(ok: boolean): void;
}

/** Makes a fresh watch for each run of one kind of agent. */
export type WatchFactory = () => AgentWatch;

export interface AgentResult {
  /** The agent's final text. */
  text: string;
  /** Present when `--json-schema` was passed and the CLI validated the answer. */
  structured: unknown;
  sessionId: string | null;
}

export const BASE_AGENT_ARGS = ['-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'dontAsk', '--permission-prompts', 'none', '--restricted'];

export function agentArgs(a: Pick<AgentRun, 'args' | 'persistSession' | 'resume'>): string[] {
  const args = [...BASE_AGENT_ARGS];
  if (a.resume) args.push('--resume', a.resume);
  else if (!a.persistSession) args.push('--no-session-persistence');
  return [...args, ...a.args];
}

/** Runs the CLI once. Rejects on timeout, abort, a non-JSON envelope or `is_error`. */
export async function runAgent(a: AgentRun): Promise<AgentResult> {
  const r = await run(a.bin ?? 'claude', agentArgs(a), {
    cwd: a.cwd,
    env: { ...a.env, ...agentAuthEnv() },
    stdin: a.prompt,
    timeoutMs: a.timeoutMs,
    signal: a.signal,
    onStdoutLine: a.watch ? (l) => a.watch!.event(l) : undefined,
    onSpawn: a.watch ? (pid) => a.watch!.spawned(pid, a.cwd) : undefined,
  });
  try {
    return parseRun(r, a.timeoutMs, a.watch);
  } catch (err) {
    a.watch?.exited(false);
    throw err;
  }
}

function parseRun(r: Awaited<ReturnType<typeof run>>, timeoutMs: number, watch?: AgentWatch): AgentResult {
  const a = { timeoutMs };
  if (r.aborted) throw new Error('agent aborted');
  if (r.timedOut) throw new Error(`agent timed out after ${Math.round(a.timeoutMs / 60_000)} min`);

  const envelope = findResult(r.stdout);
  if (!envelope) {
    const detail = tail(r.stderr || r.stdout, 400) || 'no output';
    throw new Error(`agent exited with code ${r.code}: ${detail}`);
  }
  const text = typeof envelope['result'] === 'string' ? envelope['result'] : '';
  if (envelope['is_error'] === true || r.code !== 0) {
    const errors = Array.isArray(envelope['errors']) ? envelope['errors'].join('; ') : '';
    throw new Error(`agent failed (${String(envelope['subtype'] ?? 'error')}): ${tail(text || errors, 400) || 'no detail'}`);
  }
  const sessionId = typeof envelope['session_id'] === 'string' ? envelope['session_id'] : null;
  watch?.exited(true);
  return { text, structured: envelope['structured_output'], sessionId };
}

/** The final `result` event of a stream-json run, or null. */
export function findResult(stdout: string): Record<string, unknown> | null {
  const lines = stdout.trim().split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const e: unknown = JSON.parse(lines[i]!);
      if (e && typeof e === 'object' && !Array.isArray(e) && (e as Record<string, unknown>)['type'] === 'result') return e as Record<string, unknown>;
    } catch {
      /* not JSON, or cut off */
    }
  }
  return null;
}
