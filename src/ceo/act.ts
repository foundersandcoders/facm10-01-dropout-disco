import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { run, tail } from '../build/proc.js';

/**
 * What the CEO loop (code, not the model) does around a change: check the checkout is
 * safe to change, judge the files changed, run the checks, revert, commit and push.
 */

export interface Git {
  (args: string[], stdin?: string): Promise<{ code: number | null; stdout: string; stderr: string }>;
}

export function gitIn(dir: string, env: Record<string, string>): Git {
  return (args, stdin) => run('git', args, { cwd: dir, env, stdin, timeoutMs: 120_000 });
}

export interface Changed {
  path: string;
  untracked: boolean;
}

/** Every path that differs from HEAD, untracked files included (one by one). */
export async function changedFiles(git: Git): Promise<Changed[]> {
  const r = await git(['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  if (r.code !== 0) throw new Error(`git status failed: ${tail(r.stderr, 300)}`);
  const parts = r.stdout.split('\0').filter(Boolean);
  const out: Changed[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const xy = p.slice(0, 2);
    out.push({ path: p.slice(3), untracked: xy === '??' });
    if (xy[0] === 'R' || xy[0] === 'C') {
      // The next entry is the rename's source: changed too.
      out.push({ path: parts[++i]!, untracked: false });
    }
  }
  return out;
}

export async function currentBranch(git: Git): Promise<string> {
  const r = await git(['rev-parse', '--abbrev-ref', 'HEAD']);
  return r.stdout.trim();
}

/** Puts every listed path back as it is in HEAD, and deletes the untracked ones. */
export async function revert(git: Git, dir: string, files: Changed[]): Promise<void> {
  const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
  if (tracked.length) {
    await git(['reset', '-q', '--', ...tracked]);
    await git(['checkout', 'HEAD', '--', ...tracked]);
  }
  for (const f of files.filter((x) => x.untracked)) rmSync(join(dir, f.path), { force: true, recursive: true });
}

/**
 * Paths the CEO may never change: credentials, its own guardrails and the supervisor,
 * the dependency and check configuration, the product, git internals.
 */
export const FORBIDDEN_PATHS: { test: (p: string) => boolean; why: string }[] = [
  { test: (p) => /(^|\/)\.env($|\.)/.test(p) && !p.endsWith('.env.example'), why: 'environment and keys' },
  { test: (p) => p.startsWith('src/ceo/') || p.startsWith('test/ceo'), why: "the CEO's own code and its guardrails" },
  { test: (p) => p.startsWith('scripts/supervise') || p === 'src/supervisor.ts', why: 'the supervisor' },
  { test: (p) => ['package.json', 'package-lock.json', 'tsconfig.json', 'vitest.config.ts'].includes(p), why: 'dependencies and the check configuration' },
  { test: (p) => p.startsWith('.git/') || p.startsWith('.github/') || p.startsWith('.claude/') || p.startsWith('node_modules/'), why: 'git, CI and agent settings' },
  { test: (p) => p.startsWith('product/') || p.includes('picnic/') || p.startsWith('..') || p.startsWith('/'), why: 'the product, or outside the factory' },
  { test: (p) => /\.(pem|key|p12)$/.test(p) || /credential|secret|token/i.test(p), why: 'keys and credentials' },
];

export function forbiddenPath(path: string): string | null {
  for (const f of FORBIDDEN_PATHS) if (f.test(path)) return `${path} (${f.why})`;
  return null;
}

/**
 * Lines that hold the factory's safety: permission rules, the sandbox, keeping factory
 * variables and keys from the agents, ONLY_ISSUES and the on/off switch. A change that
 * adds or removes such a line is never committed by the CEO; a person decides.
 */
export const SENSITIVE_LINE =
  /allowedTools|disallowedTools|--tools|permission-mode|permission-prompts|dontAsk|bypassPermissions|--restricted|sandbox|denyRead|allowedDomains|secretDirs|UNSANDBOXED_BASH|Bash\(|childEnv|FACTORY_ENV_KEYS|EXTRA_STRIPPED_KEYS|agentAuthEnv|OAUTH_TOKEN|API_KEY|GH_TOKEN|GITHUB_TOKEN|ONLY_ISSUES|onlyIssues|setOn\b|isOn\b|X-Factory|x-factory|\/api\/(on|off)|blockers|state\.json/;

/** The safety lines a change adds or removes, or [] when there are none. */
export async function sensitiveLines(git: Git, dir: string, files: Changed[]): Promise<string[]> {
  const hits: string[] = [];
  const tracked = files.filter((f) => !f.untracked).map((f) => f.path);
  if (tracked.length) {
    const d = await git(['diff', '--no-color', '-U0', 'HEAD', '--', ...tracked]);
    for (const line of d.stdout.split('\n')) {
      if ((line.startsWith('+') || line.startsWith('-')) && !line.startsWith('+++') && !line.startsWith('---') && SENSITIVE_LINE.test(line)) hits.push(line.slice(0, 200));
    }
  }
  const { readFileSync } = await import('node:fs');
  for (const f of files.filter((x) => x.untracked && !x.path.startsWith('test/'))) {
    let text = '';
    try {
      text = readFileSync(join(dir, f.path), 'utf8');
    } catch {
      continue;
    }
    for (const line of text.split('\n')) if (SENSITIVE_LINE.test(line)) hits.push(`+${line.slice(0, 200)}`);
  }
  return hits;
}

/** The whole change as a patch, untracked files included, for a person to apply. */
export async function patchOf(git: Git, files: Changed[]): Promise<string> {
  const untracked = files.filter((f) => f.untracked).map((f) => f.path);
  if (untracked.length) await git(['add', '--intent-to-add', '--', ...untracked]);
  const d = await git(['diff', '--no-color', 'HEAD', '--', ...files.map((f) => f.path)]);
  if (untracked.length) await git(['reset', '-q', '--', ...untracked]);
  return d.stdout;
}

export function saveProposal(workDir: string, at: number, text: string): string {
  const dir = join(workDir, 'ceo', 'proposals');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${new Date(at).toISOString().replace(/[:.]/g, '-')}.patch`);
  writeFileSync(file, text);
  return file;
}

export const DEFAULT_VERIFY: string[][] = [
  ['npx', 'tsc', '--noEmit'],
  ['npx', 'vitest', 'run'],
];

/** Runs each command in turn. Null when all pass, else what failed. */
export async function verify(dir: string, commands: string[][], env: Record<string, string>, timeoutMs: number): Promise<string | null> {
  for (const [cmd, ...args] of commands) {
    const r = await run(cmd!, args, { cwd: dir, env, timeoutMs });
    if (r.code !== 0) return `\`${[cmd, ...args].join(' ')}\` failed${r.timedOut ? ' (timed out)' : ''}:\n${tail(r.stdout + '\n' + r.stderr, 2000)}`;
  }
  return null;
}

export interface CommitInput {
  problem: string;
  evidence: string;
  fix: string;
  author: string;
}

export function commitMessage(c: Omit<CommitInput, 'author'>): string {
  const first = c.problem.split('\n')[0]!.trim().replace(/\.$/, '');
  const subject = `CEO: ${first.length > 64 ? first.slice(0, 63) + '…' : first}`;
  return [subject, '', `Problem: ${c.problem.trim()}`, '', `Evidence: ${c.evidence.trim()}`, '', `Fix: ${c.fix.trim()}`, '', 'by the factory CEO agent', '', 'Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>', ''].join('\n');
}

/** Commits exactly these files. Returns the new commit's sha. */
export async function commitFiles(git: Git, files: Changed[], c: CommitInput): Promise<string> {
  const paths = files.map((f) => f.path);
  const add = await git(['add', '-A', '--', ...paths]);
  if (add.code !== 0) throw new Error(`git add failed: ${tail(add.stderr, 300)}`);
  const r = await git(['commit', '-q', '--author', c.author, '-F', '-', '--', ...paths], commitMessage(c));
  if (r.code !== 0) throw new Error(`git commit failed: ${tail(r.stderr || r.stdout, 300)}`);
  return (await git(['rev-parse', 'HEAD'])).stdout.trim();
}

/** Pushes the current branch to origin. Null on success, else the error. */
export async function pushBranch(git: Git, branch: string): Promise<string | null> {
  const r = await git(['push', 'origin', `HEAD:refs/heads/${branch}`]);
  return r.code === 0 ? null : tail(r.stderr || r.stdout, 400) || `exit ${r.code}`;
}

/** The only switch the CEO touches: off. It never turns the factory on. */
export async function switchFactoryOff(base: string): Promise<boolean> {
  try {
    const r = await fetch(`${base}/api/off`, { method: 'POST', headers: { 'X-Factory': '1' }, signal: AbortSignal.timeout(5000) });
    return r.ok;
  } catch {
    return false;
  }
}
