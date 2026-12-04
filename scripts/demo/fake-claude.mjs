#!/usr/bin/env node
// A stand-in for the `claude` CLI that prints a believable stream-json run, slowly.
// Used only by `npm run demo`. The role comes from FAKE_ROLE.
const role = process.env.FAKE_ROLE ?? 'coder';
const speed = Number(process.env.FAKE_SPEED ?? 1);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms / speed));
const out = (e) => process.stdout.write(JSON.stringify(e) + '\n');
const SCRIPTS = {
  coder: [
    ['Read', { file_path: 'AGENTS.md' }], ['Read', { file_path: 'ARCHITECTURE.md' }], ['Read', { file_path: 'CODING_STANDARDS.md' }],
    ['Glob', { pattern: 'openspec/changes/add-first-build-personal-list/**' }], ['Read', { file_path: 'apps/web/src/App.tsx' }],
    ['text', 'The release version needs a menu on both screens. I will add it to the app shell.'],
    ['Edit', { file_path: 'apps/web/src/App.tsx' }], ['Write', { file_path: 'apps/web/src/release/version.ts' }],
    ['Write', { file_path: 'docs/rollback.md' }], ['Bash', { command: 'pnpm format' }], ['Bash', { command: 'pnpm check' }],
    ['Edit', { file_path: 'apps/web/src/release/version.ts' }], ['Bash', { command: 'pnpm check' }], ['Bash', { command: 'pnpm test:e2e' }],
    ['StructuredOutput', {}],
  ],
  validator: [
    ['Read', { file_path: 'openspec/changes/add-first-build-personal-list/specs/app-delivery/spec.md' }],
    ['mcp__playwright__browser_navigate', { url: 'http://127.0.0.1:41733/' }], ['mcp__playwright__browser_snapshot', {}],
    ['mcp__playwright__browser_click', { element: 'Menu button' }], ['text', 'The menu shows version 0.1.0 and a link to the release notes.'],
    ['mcp__playwright__browser_console_messages', {}], ['Read', { file_path: 'docs/rollback.md' }], ['StructuredOutput', {}],
  ],
  reviewer: [
    ['Bash', { command: 'git diff origin/main...HEAD --stat' }], ['Read', { file_path: '.agents/skills/code-review/SKILL.md' }],
    ['Bash', { command: 'git diff origin/main...HEAD' }], ['Read', { file_path: 'apps/web/src/release/version.ts' }],
    ['text', 'Standards axis: the version is read in a screen component, not through the store.'], ['StructuredOutput', {}],
  ],
  fixer: [['Read', { file_path: 'apps/web/src/release/version.ts' }], ['Edit', { file_path: 'apps/web/src/store.ts' }], ['Bash', { command: 'pnpm check' }], ['StructuredOutput', {}]],
};
const model = role === 'reviewer' ? 'claude-sonnet-5-5' : 'claude-opus-5-5';
const session = `demo-${role}-${process.pid}`;
out({ type: 'system', subtype: 'init', model, session_id: session, cwd: process.cwd() });
let context = 14_000 + Math.floor(Math.random() * 4000);
let n = 0;
for (const [name, input] of SCRIPTS[role] ?? SCRIPTS.coder) {
  await sleep(1200 + Math.random() * 1800);
  context += 6_000 + Math.floor(Math.random() * 22_000);
  const usage = { input_tokens: 3, cache_read_input_tokens: context - 900, cache_creation_input_tokens: 897, output_tokens: 300 + Math.floor(Math.random() * 900) };
  const content = name === 'text' ? [{ type: 'text', text: input }] : [{ type: 'tool_use', id: `t${n}`, name, input }];
  out({ type: 'assistant', message: { id: `m${n++}`, model, usage, content } });
}
out({ type: 'result', subtype: 'success', is_error: false, result: 'done', session_id: session, num_turns: n, total_cost_usd: Number((context / 120_000).toFixed(2)), structured_output: {} });
