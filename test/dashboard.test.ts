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
