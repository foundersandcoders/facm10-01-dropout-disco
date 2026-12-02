import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findResult } from '../src/build/agent.js';
import { startDashboard } from '../src/dashboard/server.js';
import { describeAgentEvent, FactoryStatus } from '../src/status.js';

const stateFile = () => join(mkdtempSync(join(tmpdir(), 'status-test-')), 'state.json');

describe('status', () => {
  it('starts off, and remembers the switch across restarts', () => {
    const file = stateFile();
    expect(new FactoryStatus({ repo: 'o/r', stateFile: file, onlyIssues: null }).isOn()).toBe(false);
    new FactoryStatus({ repo: 'o/r', stateFile: file, onlyIssues: null }).setOn(true);
    expect(new FactoryStatus({ repo: 'o/r', stateFile: file, onlyIssues: null }).isOn()).toBe(true);
  });

  it('clears the activity feed when the step changes', () => {
    const s = new FactoryStatus({ repo: 'o/r', stateFile: stateFile(), onlyIssues: null });
    s.startJob({ kind: 'issue', number: 4, title: 'T', url: 'u' });
    s.phase('coder', 1);
    s.activity('Read a.ts');
    expect(s.snapshot().job!.activity).toHaveLength(1);
    s.phase('checks', 1);
    expect(s.snapshot().job!.activity).toHaveLength(0);
  });
});

describe('blockers', () => {
  it('cannot be turned on while something blocks it', () => {
    const s = new FactoryStatus({ repo: 'o/r', stateFile: stateFile(), onlyIssues: null, blockers: ['no credentials'] });
    expect(s.setOn(true)).toBe(false);
    expect(s.isOn()).toBe(false);
    expect(s.snapshot().blockers).toEqual(['no credentials']);
  });
});

describe('agent events', () => {
  const assistant = (content: unknown[]) => JSON.stringify({ type: 'assistant', message: { content } });

  it('describes tool calls in plain words', () => {
    expect(describeAgentEvent(assistant([{ type: 'tool_use', name: 'Edit', input: { file_path: 'apps/web/src/App.tsx' } }]))).toBe('Edit apps/web/src/App.tsx');
    expect(describeAgentEvent(assistant([{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm check' } }]))).toBe('$ pnpm check');
    expect(describeAgentEvent(assistant([{ type: 'tool_use', name: 'mcp__playwright__browser_navigate', input: { url: 'http://127.0.0.1:5/' } }]))).toBe('Browser: navigate http://127.0.0.1:5/');
    expect(describeAgentEvent(JSON.stringify({ type: 'user' }))).toBe('');
    expect(describeAgentEvent('not json')).toBe('');
  });

  it('finds the final result event in a stream', () => {
    const out = [JSON.stringify({ type: 'system', subtype: 'init' }), assistant([]), JSON.stringify({ type: 'result', is_error: false, session_id: 's1', structured_output: { ok: 1 } })].join('\n');
    expect(findResult(out)).toMatchObject({ session_id: 's1', structured_output: { ok: 1 } });
    expect(findResult('garbage')).toBeNull();
  });
});

describe('dashboard server', () => {
  it('serves the page and status, and needs the header to switch', async () => {
    const status = new FactoryStatus({ repo: 'o/r', stateFile: stateFile(), onlyIssues: [4] });
    const d = await startDashboard(status, { host: '127.0.0.1', port: 0 });
    try {
      expect(await (await fetch(d.url)).text()).toContain('<title>Factory</title>');
      expect(await (await fetch(`${d.url}/api/status`)).json()).toMatchObject({ repo: 'o/r', on: false, onlyIssues: [4] });
      expect((await fetch(`${d.url}/api/on`, { method: 'POST' })).status).toBe(403);
      expect(status.isOn()).toBe(false);
      expect((await fetch(`${d.url}/api/on`, { method: 'POST', headers: { 'X-Factory': '1' } })).status).toBe(200);
      expect(status.isOn()).toBe(true);
    } finally {
      await d.close();
    }
  });
});

import { writeFileSync } from 'node:fs';
import { lastUsage, projectDirName } from '../src/dashboard/box.js';
import { applyAgentEvent, contextWindowFor, type AgentInfo } from '../src/status.js';
import { runAgent } from '../src/build/agent.js';

describe('agent tracking', () => {
  const info = (): AgentInfo => ({ id: 1, role: 'coder', pid: null, project: 'picnic #4', cwd: '', model: null, startedAt: 0, endedAt: null, state: 'running', turns: 0, toolCalls: 0, lastTool: '', contextTokens: 0, contextWindow: 200_000, outputTokens: 0, costUsd: null });
  const usage = { input_tokens: 3, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000, output_tokens: 500 };

  it('counts turns once per message, tools, context and cost', () => {
    const a = info();
    const seen = new Set<string>();
    applyAgentEvent(a, JSON.stringify({ type: 'system', subtype: 'init', model: 'claude-opus-5-5' }), seen);
    // One turn arriving as two events with the same message id.
    applyAgentEvent(a, JSON.stringify({ type: 'assistant', message: { id: 'm1', usage, content: [{ type: 'text', text: 'hi' }] } }), seen);
    applyAgentEvent(a, JSON.stringify({ type: 'assistant', message: { id: 'm1', usage, content: [{ type: 'tool_use', name: 'Bash', input: { command: 'pnpm check' } }] } }), seen);
    applyAgentEvent(a, JSON.stringify({ type: 'result', total_cost_usd: 0.42, num_turns: 1 }), seen);
    expect(a).toMatchObject({ model: 'claude-opus-5-5', contextWindow: 1_000_000, turns: 1, toolCalls: 1, lastTool: '$ pnpm check', contextTokens: 42_003, outputTokens: 500, costUsd: 0.42 });
  });

  it('knows the context windows', () => {
    expect(contextWindowFor('claude-sonnet-5-5')).toBe(1_000_000);
    expect(contextWindowFor('claude-3-haiku')).toBe(200_000);
    expect(contextWindowFor('anything', 500_000)).toBe(500_000);
  });

  it('gets PID and events from a real child process', async () => {
    const s = new FactoryStatus({ repo: 'o/picnic', stateFile: stateFile(), onlyIssues: null });
    s.startJob({ kind: 'issue', number: 4, title: 'T', url: 'u' });
    const fake = join(import.meta.dirname, '..', 'scripts', 'demo', 'fake-claude.mjs');
    await runAgent({ cwd: tmpdir(), prompt: '', args: [], env: { ...process.env, FAKE_ROLE: 'fixer', FAKE_SPEED: '1000' } as Record<string, string>, timeoutMs: 30_000, signal: new AbortController().signal, bin: fake, watch: s.watchAgent('fixer') });
    const [a] = s.snapshot().agents;
    expect(a).toMatchObject({ role: 'fixer', project: 'picnic #4', state: 'done', turns: 4, toolCalls: 4 });
    expect(a!.pid).toBeGreaterThan(0);
    expect(a!.contextTokens).toBeGreaterThan(0);
  });
});

describe('box scan', () => {
  it('names project folders the way Claude Code does', () => {
    expect(projectDirName('/workspace')).toBe('-workspace');
    expect(projectDirName('/tmp/claude-1000/-workspace/x')).toBe('-tmp-claude-1000--workspace-x');
  });

  it('reads the last usage from a transcript tail', () => {
    const f = join(mkdtempSync(join(tmpdir(), 'box-')), 's.jsonl');
    const line = (n: number) => JSON.stringify({ type: 'assistant', message: { model: 'claude-opus-5-5', usage: { input_tokens: 1, cache_read_input_tokens: n, cache_creation_input_tokens: 0 } } });
    writeFileSync(f, [line(10), JSON.stringify({ type: 'user' }), line(20), '{"type":"system"}'].join('\n') + '\n');
    expect(lastUsage(f)).toEqual({ model: 'claude-opus-5-5', contextTokens: 21 });
  });
});
