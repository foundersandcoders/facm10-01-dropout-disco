// Deterministic stand-ins for the four model-backed parts (classifier, spec writer,
// coder, validator), scripted for test/transcripts/basic.jsonl. Used by the end-to-end
// test and by `npm run demo`, so the whole pipeline can run with no model access.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Coder, Validator } from '../../src/build/index.js';
import type { Classifier, SpecWriter } from '../../src/intake/index.js';

/** What a correct intake model returns for basic.jsonl (see basic.expected.md). */
export const scriptedClassifier: Classifier = async (ctx) => {
  const id = (re: RegExp) => ctx.batch.find((e) => re.test(e.text))!.id;
  const all = ctx.batch.map((e) => e.text).join('\n');
  if (/shared shopping list/.test(all)) {
    return {
      actions: [
        { type: 'new_request', eventIds: [id(/shopping/)], requirement: 'People share one shopping list: add items and tick them off.' },
        { type: 'raise_decision', eventIds: [id(/shopping/)], question: 'How do people access the shared list?', options: ['shareable link', 'login'], default: 'shareable link' },
        { type: 'ignore', eventIds: [id(/lol/)] },
      ],
    };
  }
  if (/link is fine/.test(all)) {
    // The decision id comes from reply matching, not from the script.
    const replied = ctx.batch.find((e) => /link is fine/.test(e.text))!.replyTo?.decisionIds ?? [];
    if (replied.length !== 1) throw new Error(`reply matching failed: ${JSON.stringify(replied)}`);
    return {
      actions: [
        { type: 'confirm_decision', eventIds: [id(/link is fine/)], decisionId: replied[0]!, choice: 'shareable link' },
        { type: 'backlog', eventIds: [id(/dark mode/)], text: 'Dark mode' },
      ],
    };
  }
  if (/go to the bottom/.test(all)) {
    return {
      actions: [
        { type: 'conflict', eventIds: [id(/bottom/), id(/disappear/)], question: 'What happens to ticked items?', options: ['go to the bottom', 'disappear'], parties: ['Alex', 'Jo'] },
        { type: 'ignore', eventIds: [id(/lunch/)] },
      ],
    };
  }
  if (/jo wins/.test(all)) {
    const contested = ctx.decisions.find((d) => d.status === 'contested')!;
    return {
      actions: [
        { type: 'confirm_decision', eventIds: [id(/jo wins/)], decisionId: contested.id, choice: 'disappear' },
        { type: 'concern', eventIds: [id(/not sure/)], decisionId: 'D1', text: 'Anyone with the link can edit?' },
      ],
    };
  }
  if (/empty item/.test(all)) {
    return {
      actions: [
        { type: 'scenario', eventIds: [id(/empty item/)], title: 'Empty item is rejected', steps: ['Open the list', 'Leave the item field empty', 'Tap add'], expected: 'Nothing is added to the list', specNote: 'An empty item cannot be added.' },
        { type: 'correct_decision', eventIds: [id(/change D1/)], decisionId: 'D1', choice: 'everyone enters a name first, no password' },
        { type: 'question', eventIds: [id(/build done/)], answer: `Latest build status: ${ctx.latestBuild?.status ?? 'no build yet'}.` },
      ],
    };
  }
  throw new Error(`unscripted batch: ${all}`);
};

/** Rebuilds SPEC.md from its input, keeping the fixed sections. */
export const scriptedSpecWriter: SpecWriter = async (input) => {
  const requirements = (input.currentSpec ?? '')
    .split('\n')
    .map((l) => /^\d+\. (.*)$/.exec(l)?.[1])
    .filter((l): l is string => l !== undefined);
  for (const c of input.changes) if (c.kind !== 'decision') requirements.push(c.text);
  const spec = [
    '# Shared shopping list',
    '## Summary',
    'A shared shopping list web app.',
    '## Requirements',
    ...requirements.map((r, i) => `${i + 1}. ${r}`),
    '## Decisions',
    ...input.decisions.map((d) => `- ${d.id}: ${d.question} -> ${d.chosen} (${d.status})`),
    '## Out of scope',
    '- Nothing yet.',
    '',
  ].join('\n');
  const summary = input.changes
    .map((c) => (c.kind === 'decision' ? `${c.decisionId} ${c.change}: ${c.choice}` : c.text.replace(/\.$/, '')))
    .join('; ')
    .slice(0, 72);
  return { spec, summary };
};

/**
 * Fake coder: writes a tiny static app, and on its first run records one assumption.
 * Captures every prompt it is given so tests can check nothing hidden leaks in.
 */
export function scriptedCoder(): Coder & { prompts: string[] } {
  const prompts: string[] = [];
  return {
    prompts,
    async run({ prompt, productDir }) {
      prompts.push(prompt);
      mkdirSync(join(productDir, 'dist'), { recursive: true });
      const html = `<!doctype html><title>Shopping list</title><h1>Shopping list</h1><p>build ${prompts.length}</p>\n`;
      writeFileSync(join(productDir, 'index.html'), html);
      writeFileSync(join(productDir, 'dist', 'index.html'), html);
      if (prompts.length === 1) {
        writeFileSync(join(productDir, 'ASSUMPTIONS.md'), '- Sort order of items? | newest first, oldest first | oldest first\n');
      }
      return { summary: `scripted coder run ${prompts.length}` };
    },
  };
}

/** Fake validator: every scenario fails on its first check and passes afterwards. */
export function scriptedValidator(): Validator & { seen: Set<number> } {
  const seen = new Set<number>();
  return {
    seen,
    async validate({ productDir, scenarios }) {
      const results = scenarios.map((s) => {
        const pass = seen.has(s.id);
        seen.add(s.id);
        return {
          scenarioId: s.id,
          pass,
          observed: pass ? 'Behaved as required.' : 'Pressing add with nothing typed created a blank row.',
        };
      });
      const passed = results.filter((r) => r.pass).length;
      return {
        report: { results, score: results.length === 0 ? 1 : passed / results.length, smokeOk: true },
        distDir: join(productDir, 'dist'),
      };
    },
  };
}
