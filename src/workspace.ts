import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { run, tail } from './build/proc.js';

/**
 * The factory's clone of the product repo. Git runs with the factory's own environment
 * (its `gh` login pushes); the coder never gets push access.
 */
export interface Workspace {
  readonly dir: string;
  /** Clone if missing, fetch, then check out the issue's branch: the remote one if an earlier run pushed it, else fresh from main. Discards local leftovers. */
  prepare(branch: string): Promise<void>;
  /** Commits everything the coder left. Returns false when there was nothing to commit. */
  commitAll(message: string): Promise<boolean>;
  /** True when the branch has commits that main does not. */
  hasWork(): Promise<boolean>;
  push(branch: string): Promise<void>;
}

export const branchFor = (issue: number) => `factory/issue-${issue}`;

export function createWorkspace(o: { repo: string; dir: string; timeoutMs?: number }): Workspace {
  const timeoutMs = o.timeoutMs ?? 5 * 60_000;
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined));

  const git = async (args: string[], cwd = o.dir) => {
    const r = await run('git', args, { cwd, env, timeoutMs });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${tail(r.stderr || r.stdout, 600)}`);
    return r.stdout.trim();
  };

  return {
    dir: o.dir,

    async prepare(branch) {
      if (!existsSync(o.dir)) {
        mkdirSync(dirname(o.dir), { recursive: true });
        const r = await run('gh', ['repo', 'clone', o.repo, o.dir, '--', '-q'], { cwd: dirname(o.dir), env, timeoutMs });
        if (r.code !== 0) throw new Error(`gh repo clone failed: ${tail(r.stderr, 600)}`);
      }
      await git(['fetch', '-q', '--prune', 'origin']);
      const remote = await git(['ls-remote', '--heads', 'origin', branch]);
      await git(['reset', '-q', '--hard']);
      // Keeps ignored files (node_modules, build caches) so installs stay fast.
      await git(['clean', '-q', '-fd']);
      await git(['checkout', '-q', '-B', branch, remote ? `origin/${branch}` : 'origin/main']);
    },

    async commitAll(message) {
      await git(['add', '-A']);
      if ((await git(['status', '--porcelain'])) === '') return false;
      await git(['commit', '-q', '-m', message]);
      return true;
    },

    async hasWork() {
      return (await git(['rev-list', '--count', 'origin/main..HEAD'])) !== '0';
    },

    async push(branch) {
      await git(['push', '-q', '--force-with-lease', '-u', 'origin', branch]);
    },
  };
}
