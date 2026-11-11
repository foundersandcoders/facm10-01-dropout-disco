import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Bus } from '../types.js';
import type { Queries } from '../db/index.js';

export const ASSUMPTIONS_FILE = 'ASSUMPTIONS.md';

export interface Assumption {
  question: string;
  options: string[];
  chosen: string;
}

/** The assumption lines of the file (`- ...` bullets), trimmed. Empty if there is no file. */
export function readAssumptionLines(productDir: string): string[] {
  const path = join(productDir, ASSUMPTIONS_FILE);
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => /^[-*]\s+\S/.test(l));
}

const norm = (s: string) => s.replace(/\s+/g, ' ').trim().toLowerCase();

/**
 * Parses `- question | options | what I chose`. Options are separated by `/`, `,` or
 * ` or `. With two fields the line is read as `question | chosen`. Lines with fewer
 * fields, or an empty question or choice, are not assumptions and return null.
 */
export function parseAssumptionLine(line: string): Assumption | null {
  const body = line.trim().replace(/^[-*]\s+/, '');
  const parts = body.split('|').map((p) => p.trim());
  if (parts.length < 2) return null;
  const question = parts[0] ?? '';
  const chosen = parts[parts.length - 1] ?? '';
  if (!question || !chosen) return null;
  const options = parts
    .slice(1, -1)
    .join(' / ')
    .split(/\s*\/\s*|\s*,\s*|\s+or\s+/i)
    .map((o) => o.trim())
    .filter(Boolean);
  if (!options.some((o) => norm(o) === norm(chosen))) options.push(chosen);
  return { question, options, chosen };
}

/** Lines of `after` that were not in `before`, parsed. Order of the file is kept. */
export function diffAssumptions(before: string[], after: string[]): Assumption[] {
  const seen = new Set(before.map(norm));
  const out: Assumption[] = [];
  for (const line of after) {
    const key = norm(line);
    if (seen.has(key)) continue;
    seen.add(key);
    const parsed = parseAssumptionLine(line);
    if (parsed) out.push(parsed);
  }
  return out;
}

/**
 * Inserts every assumption line that appeared since `before` as a decision (source
 * `coder`, status `assumed`) with a `raised` history row, and emits one
 * `decision_raised` for the lot. A line whose question already exists as a decision is
 * skipped, so a re-written file or a restart does not raise the same thing twice.
 * Returns the new decision ids.
 */
export function ingestAssumptions(opts: {
  productDir: string;
  before: string[];
  q: Queries;
  bus: Bus;
  chatId: string;
}): string[] {
  const fresh = diffAssumptions(opts.before, readAssumptionLines(opts.productDir));
  if (fresh.length === 0) return [];
  const { q } = opts;
  const ids = q.transaction(() => {
    const known = new Set(q.listDecisions().map((d) => norm(d.question)));
    const created: string[] = [];
    for (const a of fresh) {
      if (known.has(norm(a.question))) continue;
      known.add(norm(a.question));
      const id = q.insertDecision({
        question: a.question,
        options: a.options,
        chosen: a.chosen,
        status: 'assumed',
        source: 'coder',
      });
      q.insertDecisionHistory({ decisionId: id, action: 'raised', value: a.chosen, actor: 'coder' });
      created.push(id);
    }
    return created;
  });
  if (ids.length > 0) opts.bus.emit({ type: 'decision_raised', decisionIds: ids, chatId: opts.chatId });
  return ids;
}
