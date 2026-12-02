import { describe, expect, it } from 'vitest';
import { createGitHubIssues, FACTORY_MARKER, type GhRunner } from '../connectors/github/index.js';

function fakeGh(responses: (args: string[]) => string) {
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    return responses(args);
  };
  return { gh, calls };
}

describe('GitHub issues connector', () => {
  it('reads Cloudflare build links from the commit check runs', async () => {
    const { gh, calls } = fakeGh(() => '[{"name":"Workers Builds: picnic","status":"completed","conclusion":"success","url":"https://dash.cloudflare.com/b"}]');
    const links = await createGitHubIssues({ repo: 'o/r', gh }).getBuildLinks('abc');
    expect(calls[0]?.slice(0, 2)).toEqual(['api', 'repos/o/r/commits/abc/check-runs']);
    expect(links).toEqual([{ name: 'Workers Builds: picnic', status: 'completed', conclusion: 'success', url: 'https://dash.cloudflare.com/b' }]);
  });

  it('claims by swapping ready for in-progress and assigning itself', async () => {
    const { gh, calls } = fakeGh(() => '');
    await createGitHubIssues({ repo: 'o/r', gh }).claim(4);
    expect(calls[0]).toEqual(['issue', 'edit', '4', '-R', 'o/r', '--add-label', 'factory:in-progress', '--remove-label', 'ready-for-agent', '--add-assignee', '@me']);
  });

  it('asks for feedback with a marked comment and the needs-feedback label', async () => {
    const { gh, calls } = fakeGh(() => '');
    await createGitHubIssues({ repo: 'o/r', gh }).askForFeedback(4, 'Blue or green?');
    expect(calls[0]).toEqual(['issue', 'comment', '4', '-R', 'o/r', '--body', `${FACTORY_MARKER}\nBlue or green?`]);
    expect(calls[1]?.slice(0, 7)).toEqual(['issue', 'edit', '4', '-R', 'o/r', '--add-label', 'factory:needs-feedback']);
  });

  it('moves an issue back to ready only once a human has replied', async () => {
    const issue = (n: number) => ({ number: n, title: `t${n}`, body: '', url: `u${n}`, labels: [{ name: 'factory:needs-feedback' }] });
    const comments: Record<string, unknown[]> = {
      '1': [{ author: { login: 'foundersone' }, body: `${FACTORY_MARKER}\nQ?`, createdAt: 'a' }],
      '2': [
        { author: { login: 'foundersone' }, body: `${FACTORY_MARKER}\nQ?`, createdAt: 'a' },
        { author: { login: 'guy' }, body: 'Green', createdAt: 'b' },
      ],
    };
    const { gh, calls } = fakeGh((args) => {
      if (args[1] === 'list') return JSON.stringify([issue(1), issue(2)]);
      if (args[1] === 'view') return JSON.stringify({ comments: comments[args[2]!] });
      return '';
    });
    const answered = await createGitHubIssues({ repo: 'o/r', gh }).collectFeedback();
    expect(answered.map((a) => [a.issue.number, a.replies.map((r) => r.body)])).toEqual([[2, ['Green']]]);
    const edits = calls.filter((c) => c[1] === 'edit');
    expect(edits).toEqual([['issue', 'edit', '2', '-R', 'o/r', '--add-label', 'ready-for-agent', '--remove-label', 'factory:needs-feedback']]);
  });

  it('only lists ready issues whose blockers are all closed', async () => {
    const raw = (n: number) => ({ number: n, title: `t${n}`, body: '', url: `u${n}`, labels: [{ name: 'ready-for-agent' }] });
    const { gh } = fakeGh((args) => {
      if (args[1] === 'list') return JSON.stringify([raw(6), raw(5)]);
      if (args[0] === 'api') return args[1]!.endsWith('/6') ? '1\n' : '0\n';
      return '';
    });
    const ready = await createGitHubIssues({ repo: 'o/r', gh }).listReady();
    expect(ready.map((i) => i.number)).toEqual([5]);
  });

  it('reads the issue number from the created URL', async () => {
    const { gh } = fakeGh(() => 'https://github.com/o/r/issues/17\n');
    const i = await createGitHubIssues({ repo: 'o/r', gh }).createIssue({ title: 'T', body: 'B' });
    expect(i.number).toBe(17);
  });
});
