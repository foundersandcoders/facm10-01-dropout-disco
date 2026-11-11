import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { childEnv, run } from './proc.js';

const GIT_TIMEOUT_MS = 60_000;
const IDENTITY = ['-c', 'user.name=factory-coder', '-c', 'user.email=coder@factory.invalid'];

async function git(productDir: string, args: string[]) {
  return run('git', [...IDENTITY, ...args], { cwd: productDir, env: childEnv(), timeoutMs: GIT_TIMEOUT_MS });
}

/** Subject line of a commit, or '' if it cannot be read. */
export async function commitSubject(productDir: string, commit: string): Promise<string> {
  if (!/^[0-9a-zA-Z._/^~-]+$/.test(commit)) return '';
  const r = await git(productDir, ['log', '-1', '--format=%s', commit, '--']);
  return r.code === 0 ? r.stdout.trim() : '';
}

/** Makes sure dependency and output folders never get committed. */
export function ensureGitignore(productDir: string): void {
  const path = join(productDir, '.gitignore');
  const wanted = ['node_modules/', 'dist/'];
  if (!existsSync(path)) {
    writeFileSync(path, wanted.join('\n') + '\n');
    return;
  }
  const have = new Set(
    readFileSync(path, 'utf8')
      .split(/\r?\n/)
      .map((l) => l.trim().replace(/^\//, '').replace(/\/$/, '')),
  );
  const missing = wanted.filter((w) => !have.has(w.replace(/\/$/, '')));
  if (missing.length > 0) appendFileSync(path, '\n' + missing.join('\n') + '\n');
}

/**
 * Commits whatever the coder left uncommitted, so the product history has one coherent
 * state per round. SPEC.md is left out on purpose: it belongs to intake, which may be
 * writing and committing it at this very moment. Returns true if a commit was made.
 * Staleness is decided by the queue from `spec_changed` commits, never from HEAD, so
 * these commits cannot make a build look stale.
 */
export async function commitProductChanges(productDir: string, message: string): Promise<boolean> {
  if (!existsSync(join(productDir, '.git'))) return false;
  ensureGitignore(productDir);
  for (let attempt = 0; attempt < 3; attempt++) {
    const add = await git(productDir, ['add', '-A', '--', '.', ':(exclude)SPEC.md']);
    if (add.code === 0) {
      const staged = await git(productDir, ['diff', '--cached', '--quiet', '--', '.', ':(exclude)SPEC.md']);
      if (staged.code === 0) return false; // nothing to commit
      const commit = await git(productDir, ['commit', '-q', '--no-verify', '-m', message, '--', '.', ':(exclude)SPEC.md']);
      if (commit.code === 0) return true;
    }
    // Most likely index.lock held by intake's own commit; wait and retry.
    await new Promise((r) => setTimeout(r, 300 * (attempt + 1)));
  }
  return false;
}
