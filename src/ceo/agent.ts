import { runAgent, type AgentWatch } from '../build/agent.js';
import type { CeoLogEntry, Observation, ProposedChange, Verdict } from './state.js';

/**
 * The CEO: a headless Claude Code run in the factory's own checkout that reads what
 * the factory did since its last look and decides: healthy, watch, or intervene.
 * It changes the factory's code only for a big problem, and never touches the product.
 */

export interface CeoReport {
  verdict: Verdict;
  summary: string;
  observations: Observation[];
  change: ProposedChange | null;
  /** Set only when something is badly broken that it cannot fix: the factory is switched off, with this reason. */
  switchOff: string | null;
}

const strings = { type: 'array', items: { type: 'string' } } as const;

export const CEO_REPORT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['verdict', 'summary', 'observations', 'change', 'switchOff'],
  properties: {
    verdict: { type: 'string', enum: ['healthy', 'watch', 'intervene'] },
    summary: { type: 'string' },
    observations: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['severity', 'what', 'evidence'],
        properties: { severity: { type: 'string', enum: ['minor', 'major'] }, what: { type: 'string' }, evidence: { type: 'string' } },
      },
    },
    change: {
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['problem', 'evidence', 'fix', 'files'],
          properties: { problem: { type: 'string' }, evidence: { type: 'string' }, fix: { type: 'string' }, files: strings },
        },
      ],
    },
    switchOff: { type: ['string', 'null'] },
  },
} as const;

export function checkCeoReport(value: unknown): CeoReport {
  if (!value || typeof value !== 'object') throw new Error('the CEO returned no report');
  const r = value as Record<string, unknown>;
  const verdict = r['verdict'];
  if (verdict !== 'healthy' && verdict !== 'watch' && verdict !== 'intervene') throw new Error(`the CEO's verdict must be healthy, watch or intervene, got ${JSON.stringify(verdict)}`);
  const observations = Array.isArray(r['observations'])
    ? (r['observations'] as Record<string, unknown>[]).map((o) => ({ severity: o['severity'] === 'major' ? ('major' as const) : ('minor' as const), what: String(o['what'] ?? ''), evidence: String(o['evidence'] ?? '') }))
    : [];
  const c = r['change'];
  const change =
    c && typeof c === 'object'
      ? (() => {
          const x = c as Record<string, unknown>;
          return { problem: String(x['problem'] ?? ''), evidence: String(x['evidence'] ?? ''), fix: String(x['fix'] ?? ''), files: Array.isArray(x['files']) ? x['files'].map(String) : [] };
        })()
      : null;
  const off = typeof r['switchOff'] === 'string' && r['switchOff'].trim() ? r['switchOff'].trim() : null;
  return { verdict, summary: String(r['summary'] ?? ''), observations, change, switchOff: off };
}

/** Real problems from the first day, word for word in the prompt. */
export const MAJOR_EXAMPLES = [
  "The validator's browser was missing. The factory then told the coder only \"the app does not load cleanly\", so the coder could not reproduce anything and made guessed changes for two rounds. (One agent did not pass enough information to the next.)",
  'The fixer agreed with two findings but was not allowed to delete files. It labelled them "disputed", and the loop would have burned its remaining rounds.',
  'The reviewer crashed on a wrong git fetch ref, and the crash marker blocked that PR from ever being reviewed again.',
  "The validator's browser tool wrote snapshots into the product repo, and the factory committed them.",
  'A PR got stuck because a fix round changed nothing, so there was no new commit to trigger a review.',
  "A process fix (unstaging tool output in the commit step) silently undid the fixer's `git rm`, so the reviewer found the same problem again and the last fix round was wasted.",
  "A teammate's PR review (Jack asked for the shadcn Popover on PR #18) never reached the reviewer or fixer, because the factory did not read people's comments.",
];

export const MINOR_EXAMPLES = [
  'a single minor review finding',
  'one flaky check that passes on retry',
  'a slow run',
  'wording in a PR body',
  'a product decision or a product question',
];

export interface CeoMaterial {
  /** The factory checkout (the CEO's working directory). */
  checkout: string;
  runsDir: string;
  statusUrl: string;
  /** /api/status without the box list, or null when the factory did not answer. */
  status: unknown;
  /** What changed since the last look, one line each. */
  changes: string[];
  /** New run folders and their reports (not transcripts). */
  runs: { dir: string; files: { name: string; text: string }[]; transcripts: string[] }[];
  /** factory.log lines since the last look (the end of it, if long). */
  logTail: string;
  /** The CEO's own recent looks, oldest first. */
  history: CeoLogEntry[];
  /** `git log --oneline -8` of the checkout. */
  recentCommits: string;
  /** Null: it may change code this time. Otherwise why it may not. */
  noChangeReason: string | null;
}

export function buildCeoPrompt(m: CeoMaterial): string {
  const L: string[] = [
    'You are the CEO of a software factory. The factory builds the Picnic app (GitHub repo things-we-share/picnic) from its GitHub issues, using headless Claude Code agents:',
    '- issue loop: coder → picnic\'s checks → browser validator, up to 3 rounds, then a PR;',
    '- review loop: reviewer → fixer → checks, on every PR, again after each fix.',
    `This directory is the factory's own code. FACTORY.md describes it. Read it first if you have not.`,
    '',
    'Your job: make sure the factory works as it should. A good CEO knows that less involvement is better. Look, judge, and step in only for a big problem in how the factory works.',
    '',
    '## The bar',
    '',
    'Major: the factory itself is broken in a way that wastes rounds, loses information, blocks work, or puts junk in a PR. Step in. Real examples (all on picnic issue #4 and PR #18):',
    ...MAJOR_EXAMPLES.map((e) => `- ${e}`),
    '',
    `Minor: do not step in. For example ${MINOR_EXAMPLES.join('; ')}. Product quality is the reviewer's job, not yours.`,
    '',
    'When unsure, answer "watch", say what you are watching, and look again next time. The same "watch" in several looks in a row (see your history below) can become "intervene".',
    '',
    '## What you may and may not do',
    '',
    '- Never change the product (picnic, ~/factory-work/picnic) and never answer product questions.',
    '- Never touch .env, keys or credentials, and never weaken a safety check, the sandbox, a permission rule, ONLY_ISSUES, or the on/off switch. Never switch the factory on.',
    '- Do not edit src/ceo/, the supervisor, package.json, the lockfile or the test/tsc config. Changes there are reverted automatically.',
    '- Do not commit, push or restart anything. When you change code, the CEO loop runs `npx tsc --noEmit` and `npx vitest run`, reverts your change if they fail, and otherwise commits, pushes and restarts the factory when it is idle.',
    '- A change that touches permission rules, the sandbox, env stripping or the switch is not committed. It is saved for a person to apply.',
    '',
  ];
  if (m.noChangeReason) {
    L.push(`You may NOT change any file this time: ${m.noChangeReason}. If you would intervene, answer "intervene" and describe the change in \`change\`; a person will read it.`, '');
  } else {
    L.push(
      'You MAY change the factory\'s code this time, for a major problem only. Make the smallest change that fixes the cause, add or update a test for it in test/, and run `npx tsc --noEmit` and `npx vitest run` yourself before you finish. One problem per change.',
      '',
    );
  }
  L.push(
    '## Where to look',
    '',
    `- The factory's live status: \`curl -s ${m.statusUrl}\`.`,
    `- Every job's prompts, reports and full agent transcripts: ${m.runsDir}/<job>/ (transcript-<step>-round-<n>.jsonl, one stream-json event per line). Use Grep on them rather than reading them whole.`,
    '- GitHub, read-only: `gh issue view`, `gh issue list`, `gh pr view`, `gh pr list` (add `--repo things-we-share/picnic`).',
    '- What people say: read the teammates\' comments and reviews on the factory\'s PRs and issues (`gh pr view <n> --comments`, `gh issue view <n> --comments`). Check that what they asked for reached the agents (look for it in the prompts in the run folders). A person\'s request that the factory ignores is a factory problem.',
    '- The factory\'s git history: `git log`, `git show`, `git diff`.',
    '',
    '## What happened since your last look',
    '',
    ...(m.changes.length ? m.changes.map((c) => `- ${c}`) : ['- (nothing new; you are looking again because you said "watch" last time)']),
    '',
    '### Status now',
    '',
    m.status === null ? 'The factory did not answer at ' + m.statusUrl + '. It may be stopped or restarting.' : '```json\n' + JSON.stringify(m.status, null, 1) + '\n```',
    '',
  );
  if (m.runs.length) {
    L.push('### New and updated runs', '');
    for (const r of m.runs) {
      L.push(`#### ${r.dir}`, '');
      if (r.transcripts.length) L.push(`Transcripts: ${r.transcripts.join(', ')}`, '');
      for (const f of r.files) L.push(`${f.name}:`, '```', f.text, '```', '');
      if (!r.files.length) L.push('(no reports yet)', '');
    }
  }
  L.push('### factory.log since your last look', '', '```', m.logTail.trim() || '(nothing new)', '```', '');
  L.push('### Recent commits on the factory', '', '```', m.recentCommits.trim() || '(none)', '```', '');
  if (m.history.length) {
    L.push('### Your recent looks, oldest first', '');
    for (const h of m.history) {
      L.push(`- ${new Date(h.at).toISOString()} ${h.verdict}: ${h.summary}${h.outcome ? ` [change: ${h.outcome}${h.commit ? ` ${h.commit.slice(0, 7)}` : ''}]` : ''}`);
      for (const o of h.observations.filter((x) => x.severity === 'major')) L.push(`  - major: ${o.what}`);
    }
    L.push('');
  }
  L.push(
    '## Your answer',
    '',
    'Write for a busy person who reads it on a dashboard: plain English, short sentences, everyday words. No jargon where a simple word works.',
    '- `verdict`: "healthy", "watch" or "intervene".',
    '- `summary`: one or two short sentences on how the factory is doing.',
    '- `observations`: what you noticed, each "minor" or "major", with the evidence (file and line, run folder, log line). Empty is fine.',
    '- `change`: only with "intervene": the problem, the evidence, the fix, and the files you changed (or would change). Otherwise null.',
    '- `switchOff`: null, unless the factory is badly broken in a way you cannot fix (for example the same crash three times in a row) and leaving it on would waste work. Then the reason, in one sentence; the factory is switched off and a person decides what next.',
  );
  return L.join('\n') + '\n';
}

export interface CeoAgentOptions {
  env: Record<string, string>;
  timeoutMs: number;
  model?: string;
  bin?: string;
  watch?: () => AgentWatch;
}

/** Read-only shell commands the CEO may run. */
export function ceoBashRules(statusUrl: string): string[] {
  return [
    'Bash(git log)', 'Bash(git log *)', 'Bash(git diff)', 'Bash(git diff *)', 'Bash(git show *)', 'Bash(git status)', 'Bash(git status *)', 'Bash(git blame *)',
    'Bash(gh issue view *)', 'Bash(gh issue list *)', 'Bash(gh pr view *)', 'Bash(gh pr list *)',
    'Bash(npx tsc --noEmit)', 'Bash(npx vitest run)', 'Bash(npx vitest run *)',
    `Bash(curl -s ${statusUrl})`,
  ];
}

/** Edit and Write only when it may change code this time. */
export function ceoArgs(o: { model?: string; canEdit: boolean; runsDir: string; statusUrl: string }): string[] {
  const tools = ['Bash', 'Read', 'Glob', 'Grep', ...(o.canEdit ? ['Edit', 'Write'] : [])];
  const args = [
    '--tools',
    tools.join(','),
    '--allowedTools',
    ['Read', 'Glob', 'Grep', ...(o.canEdit ? ['Edit', 'Write'] : []), ...ceoBashRules(o.statusUrl)].join(','),
    '--add-dir',
    o.runsDir,
    '--strict-mcp-config',
    '--json-schema',
    JSON.stringify(CEO_REPORT_SCHEMA),
  ];
  if (o.model) args.push('--model', o.model);
  return args;
}

export interface CeoAgent {
  look(prompt: string, o: { cwd: string; canEdit: boolean; runsDir: string; statusUrl: string; signal: AbortSignal }): Promise<CeoReport>;
}

export function createCeoAgent(o: CeoAgentOptions): CeoAgent {
  return {
    async look(prompt, l) {
      const r = await runAgent({ cwd: l.cwd, prompt, args: ceoArgs({ model: o.model, canEdit: l.canEdit, runsDir: l.runsDir, statusUrl: l.statusUrl }), env: o.env, timeoutMs: o.timeoutMs, signal: l.signal, bin: o.bin, watch: o.watch?.() });
      return checkCeoReport(r.structured);
    },
  };
}
