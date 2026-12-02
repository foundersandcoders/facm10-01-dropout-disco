import { FACTORY_MARKER, type Comment, type Issue } from '../connectors/github/index.js';

/** One picnic issue, as the factory works on it. */
export interface WorkItem {
  number: number;
  title: string;
  body: string;
  url: string;
  /** From the `Spec: openspec/...` line picnic puts at the top of each issue. */
  specPath: string | null;
  /** The `- [ ]` lines under `## Acceptance criteria`. What the validator checks. */
  criteria: string[];
  /** Every comment, oldest first, including the factory's questions and the answers. */
  discussion: Comment[];
}

export function parseSpecPath(body: string): string | null {
  const m = body.match(/^Spec:\s*`?([^\s`]+)`?\s*$/m);
  return m?.[1] ?? null;
}

/** The issue a PR closes, from picnic's template line `Issue: Closes #12` or any `Closes/Fixes/Resolves #12`. */
export function parseClosedIssue(body: string): number | null {
  const m = body.match(/\b(?:closes|fixes|resolves)\s+#(\d+)/i);
  return m ? Number(m[1]) : null;
}

export function parseCriteria(body: string): string[] {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((l) => /^#{1,6}\s+acceptance criteria\s*$/i.test(l.trim()));
  if (start === -1) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (/^#{1,6}\s/.test(line.trim())) break;
    const m = line.match(/^\s*[-*]\s+\[[ xX]\]\s+(.+)$/);
    if (m) out.push(m[1]!.trim());
  }
  return out;
}

export function toWorkItem(issue: Issue, discussion: Comment[]): WorkItem {
  return {
    number: issue.number,
    title: issue.title,
    body: issue.body,
    url: issue.url,
    specPath: parseSpecPath(issue.body),
    criteria: parseCriteria(issue.body),
    discussion,
  };
}

/** The discussion as plain text for a prompt. The factory's own comments are labelled as such. */
export function formatDiscussion(comments: Comment[]): string {
  return comments
    .map((c) => {
      const ours = c.body.startsWith(FACTORY_MARKER);
      const who = ours ? 'factory (you, in an earlier run)' : c.author;
      const text = ours ? c.body.slice(FACTORY_MARKER.length).trim() : c.body.trim();
      return `--- ${who}, ${c.createdAt}\n${text}`;
    })
    .join('\n\n');
}
