import type { LoopOutcome } from './build/loop.js';
import type { CoderQuestion } from './build/coder.js';
import type { WorkItem } from './issue.js';

const bullets = (items: string[], none: string) => (items.length > 0 ? items : [none]).map((i) => `- ${i}`).join('\n');

/** The pull request title: picnic wants one imperative sentence naming the outcome; the issue title already is one. */
export const prTitle = (item: WorkItem) => item.title;

/**
 * Fills picnic's .github/pull_request_template.md. Picnic squashes, so this body becomes
 * the commit message on main: no "Generated with" line (CODING_STANDARDS.md).
 */
export function prBody(item: WorkItem, o: LoopOutcome): string {
  const c = o.coder;
  const checked: string[] = [];
  const notChecked = [...c.notChecked];
  for (const r of o.checks?.results ?? []) checked.push(`\`${r.name}\`: ${r.ok ? 'passed' : 'failed'}`);
  for (const r of o.validation?.results ?? []) {
    const line = `Criterion ${r.criterion} (${r.method === 'code' ? 'read the code' : `browser, WebKit, iPhone 15`}): ${r.observed}`;
    if (r.verdict === 'not_checkable') notChecked.push(line);
    else checked.push(`${r.verdict === 'pass' ? 'Pass' : 'FAIL'}. ${line}`);
  }

  const sections: string[] = [];
  if (o.status !== 'passed') {
    const why =
      o.status === 'needs_feedback'
        ? `waiting for answers in #${item.number}`
        : `stopped after ${o.rounds} round(s) with problems left`;
    sections.push(
      `> [!NOTE]\n> **Draft from the factory: ${why}.** This shows progress so far. The factory picks it up again when the issue is back in \`ready-for-agent\`.`,
      ...(o.failures.length > 0 ? [`Still failing:\n${bullets(o.failures.map((f) => f.split('\n')[0]!), '')}`] : []),
    );
  }
  sections.push(
    c.summary.trim(),
    `Spec: ${item.specPath ?? 'none named in the issue'}\nIssue: Closes #${item.number}`,
    `Product:\n${bullets(c.product, 'None')}`,
    `Decisions:\n${bullets(c.decisions, 'None')}`,
    `Dependencies:\n${bullets(c.dependencies, 'None')}`,
    `Differs from the spec:\n${bullets(c.differsFromSpec, 'Nothing')}`,
  );
  if (c.ownerMustDo.length > 0) sections.push(`Owner must do:\n${bullets(c.ownerMustDo, '')}`);
  sections.push(`Checked:\n${bullets(checked, 'Nothing yet')}`, `Not checked:\n${bullets(notChecked, 'Nothing')}`);
  return sections.join('\n\n') + '\n';
}

/** The parts of picnic's PR template an agent fills in. */
export interface PrDescription {
  summary: string;
  product: string[];
  decisions: string[];
  dependencies: string[];
  differsFromSpec: string[];
  ownerMustDo: string[];
  checked: string[];
  notChecked: string[];
}

/**
 * Picnic's PR template from description fields, for when a fixer has changed the PR.
 * Same sections and wording as `prBody`.
 */
export function renderPrDescription(d: PrDescription, o: { specPath: string | null; issueNumber: number | null; draftNote?: string }): string {
  const sections: string[] = [];
  if (o.draftNote) sections.push(`> [!NOTE]\n> ${o.draftNote}`);
  sections.push(
    d.summary.trim(),
    `Spec: ${o.specPath ?? 'none named in the issue'}${o.issueNumber !== null ? `\nIssue: Closes #${o.issueNumber}` : ''}`,
    `Product:\n${bullets(d.product, 'None')}`,
    `Decisions:\n${bullets(d.decisions, 'None')}`,
    `Dependencies:\n${bullets(d.dependencies, 'None')}`,
    `Differs from the spec:\n${bullets(d.differsFromSpec, 'Nothing')}`,
  );
  if (d.ownerMustDo.length > 0) sections.push(`Owner must do:\n${bullets(d.ownerMustDo, '')}`);
  sections.push(`Checked:\n${bullets(d.checked, 'Nothing yet')}`, `Not checked:\n${bullets(d.notChecked, 'Nothing')}`);
  return sections.join('\n\n') + '\n';
}

/** All the coder's questions in one comment, numbered so people can answer "1: B". */
export function questionsComment(questions: CoderQuestion[], prUrl: string | null): string {
  const lines = [
    `I have ${questions.length === 1 ? 'a question' : `${questions.length} questions`} before I can finish this. Reply in one comment; "1: B, 2: my recommendation is fine" is enough. I carry on when someone replies.`,
    '',
  ];
  questions.forEach((q, i) => {
    lines.push(`**${i + 1}. ${q.question}**`);
    q.options.forEach((opt, j) => lines.push(`   ${String.fromCharCode(65 + j)}. ${opt}`));
    if (q.recommendation) lines.push(`   _Recommendation: ${q.recommendation}_`);
    lines.push('');
  });
  if (prUrl) lines.push(`Work so far: ${prUrl}`);
  return lines.join('\n').trim();
}

export function doneComment(o: LoopOutcome, prUrl: string): string {
  if (o.status === 'passed') return `Ready for review: ${prUrl}\n\nAll checks and acceptance criteria passed in round ${o.rounds}.`;
  return [
    `Draft pull request: ${prUrl}`,
    '',
    `I stopped after ${o.rounds} round(s). Still failing:`,
    ...o.failures.map((f) => `- ${f.split('\n')[0]}`),
    '',
    'Add `ready-for-agent` again (with a comment on what to change, if you like) to send it back to me.',
  ].join('\n');
}
