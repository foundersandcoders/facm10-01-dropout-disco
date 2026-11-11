import { agentAuthEnv, childEnv, run, tail } from './proc.js';

/**
 * Thin wrapper around the Claude Code CLI in print mode.
 *
 * Flags used here were checked against `claude --help` (v2.1.322) and
 * code.claude.com/docs (headless, cli-reference, permissions, sandboxing):
 *   -p                          non-interactive, prompt on stdin
 *   --output-format json        one result object: { is_error, subtype, result, structured_output? }
 *   --permission-mode dontAsk   anything not pre-allowed is denied instead of prompting
 *   --permission-prompts none   nobody answers prompts; the model is told not to retry
 *   --restricted                ignores user/project/local settings files, confines the
 *                               file tools to the working directory, refuses bypassPermissions
 *   --no-session-persistence    no transcript on disk
 */
export interface AgentRun {
  cwd: string;
  prompt: string;
  /** Extra CLI arguments (tools, settings, MCP config, schema). */
  args: string[];
  timeoutMs: number;
  signal: AbortSignal;
  /** Binary to run. Default `claude`. */
  bin?: string;
}

export interface AgentResult {
  /** The agent's final text. */
  text: string;
  /** Present when `--json-schema` was passed and the CLI validated the answer. */
  structured: unknown;
}

export const BASE_AGENT_ARGS = [
  '-p',
  '--output-format',
  'json',
  '--permission-mode',
  'dontAsk',
  '--permission-prompts',
  'none',
  '--restricted',
  '--no-session-persistence',
];

/** Runs the CLI once. Rejects on timeout, abort, a non-JSON envelope or `is_error`. */
export async function runAgent(a: AgentRun): Promise<AgentResult> {
  const r = await run(a.bin ?? 'claude', [...BASE_AGENT_ARGS, ...a.args], {
    cwd: a.cwd,
    env: childEnv(process.env, agentAuthEnv()),
    stdin: a.prompt,
    timeoutMs: a.timeoutMs,
    signal: a.signal,
  });
  if (r.aborted) throw new Error('agent aborted');
  if (r.timedOut) throw new Error(`agent timed out after ${Math.round(a.timeoutMs / 60_000)} min`);

  let envelope: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(r.stdout.trim());
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      envelope = parsed as Record<string, unknown>;
    }
  } catch {
    /* handled below */
  }
  if (!envelope) {
    const detail = tail(r.stderr || r.stdout, 400) || 'no output';
    throw new Error(`agent exited with code ${r.code}: ${detail}`);
  }
  const text = typeof envelope['result'] === 'string' ? envelope['result'] : '';
  if (envelope['is_error'] === true || r.code !== 0) {
    const errors = Array.isArray(envelope['errors']) ? envelope['errors'].join('; ') : '';
    throw new Error(`agent failed (${String(envelope['subtype'] ?? 'error')}): ${tail(text || errors, 400) || 'no detail'}`);
  }
  return { text, structured: envelope['structured_output'] };
}
