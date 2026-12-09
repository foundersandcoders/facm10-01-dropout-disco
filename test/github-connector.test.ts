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

  it('labels ready issues blocked while a blocker is open, and unlabels them after', async () => {
    const raw = (n: number, labels: string[]) => ({ number: n, title: `t${n}`, body: '', url: `u${n}`, labels: labels.map((name) => ({ name })) });
    const { gh, calls } = fakeGh((args) => {
      if (args[1] === 'list') return JSON.stringify([raw(5, ['ready-for-agent', 'blocked']), raw(6, ['ready-for-agent']), raw(7, ['ready-for-agent', 'blocked']), raw(8, ['ready-for-agent'])]);
      if (args[0] === 'api') return /\/(6|7)$/.test(args[1]!) ? '1\n' : '0\n';
      return '';
    });
    const ready = await createGitHubIssues({ repo: 'o/r', gh }).listReady();
    expect(ready.map((i) => i.number)).toEqual([5, 8]);
    expect(calls.filter((c) => c[1] === 'edit')).toEqual([
      ['issue', 'edit', '5', '-R', 'o/r', '--remove-label', 'blocked'],
      ['issue', 'edit', '6', '-R', 'o/r', '--add-label', 'blocked'],
    ]);
  });

  it('does not count bot comments (like a deploy status) or its own as feedback', async () => {
    const { gh } = fakeGh((args) => {
      if (args[0] === 'pr') return JSON.stringify({ reviews: [{ author: { login: 'jrans' }, body: 'Use the Popover', state: 'COMMENTED', submittedAt: '2026-12-02T17:02:50Z' }] });
      if (args[1]!.includes('/issues/')) {
        return JSON.stringify([
          { user: { login: 'cloudflare-workers-and-pages[bot]', type: 'Bot' }, body: 'Deployed', created_at: '2026-12-02T18:02:03Z' },
          { user: { login: 'foundersone', type: 'User' }, body: `${FACTORY_MARKER}\nreview`, created_at: '2026-12-02T17:13:17Z' },
          { user: { login: 'Voxoff', type: 'User' }, body: 'Please delete it', created_at: '2026-12-02T16:58:23Z' },
        ]);
      }
      return JSON.stringify([{ user: { login: 'some-bot[bot]', type: 'Bot' }, body: 'lint', path: 'a.ts', line: 1, created_at: '2026-12-02T18:00:00Z' }]);
    });
    const feedback = await createGitHubIssues({ repo: 'o/r', gh }).getPrFeedback(18);
    expect(feedback.map((f) => [f.kind, f.author])).toEqual([['comment', 'Voxoff'], ['review', 'jrans']]);
  });

  it('reads the issue number from the created URL', async () => {
    const { gh } = fakeGh(() => 'https://github.com/o/r/issues/17\n');
    const i = await createGitHubIssues({ repo: 'o/r', gh }).createIssue({ title: 'T', body: 'B' });
    expect(i.number).toBe(17);
  });
});
