import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createBus } from '../src/bus.js';
import { loadConfig } from '../src/config.js';
import { createQueries, openDb, type Queries } from '../src/db/index.js';
import { applyActions, outcomeToBusEvents } from '../src/intake/apply.js';
import { buildContext, checkResult, classifyBatch, renderContext } from '../src/intake/classify.js';
import { Debouncer } from '../src/intake/debounce.js';
import {
  createIntake,
  ModelOutputError,
  type BatchInfo,
  type Classifier,
  type IntakeDeps,
  type SpecWriter,
} from '../src/intake/index.js';
import { commitSpec, missingSections } from '../src/intake/specWriter.js';
import type { FactoryEvent, IntakeAction } from '../src/types.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const CHAT = 'chat-1';

// ---------- helpers ----------

const tempDirs: string[] = [];
afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

/** A throwaway product repo. Never the real product/ folder. */
function tempProductRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), 'factory-intake-'));
  tempDirs.push(dir);
  execFileSync('git', ['init', '--quiet'], { cwd: dir });
  return dir;
}

function git(dir: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
}

function commitCount(dir: string): number {
  try {
    return Number(
      execFileSync('git', ['rev-list', '--count', 'HEAD'], { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }),
    );
  } catch {
    return 0; // no commits yet
  }
}

function freshDb(): Queries {
  return createQueries(openDb(':memory:'));
}

let nextMsg = 0;
function addMessage(
  q: Queries,
  senderName: string,
  text: string,
  extra: { replyToExternalId?: string; chatId?: string; allowed?: boolean } = {},
): number {
  nextMsg++;
  return q.insertEvent({
    channel: 'fake',
    chatId: extra.chatId ?? CHAT,
    externalId: `x${nextMsg}`,
    direction: 'in',
    senderId: senderName.toLowerCase(),
    senderName,
    text,
    replyToExternalId: extra.replyToExternalId ?? null,
    allowed: extra.allowed,
  });
}

/** Deterministic stand-in for the spec writer model: rebuilds SPEC.md from its input. */
function mockSpecWriter(): SpecWriter & { calls: number } {
  const writer = (async (input) => {
    writer.calls++;
    const requirements = (input.currentSpec ?? '')
      .split('\n')
      .map((l) => /^\d+\. (.*)$/.exec(l)?.[1])
      .filter((l): l is string => l !== undefined);
    for (const c of input.changes) if (c.kind !== 'decision') requirements.push(c.text);
    const spec = [
      '# Product',
      '## Summary',
      'A test product.',
      '## Requirements',
      ...requirements.map((r, i) => `${i + 1}. ${r}`),
      '## Decisions',
      ...input.decisions.map((d) => `- ${d.id}: ${d.question} -> ${d.chosen} (${d.status})`),
      '## Out of scope',
      '- Nothing yet.',
    ].join('\n');
    return { spec, summary: `Apply ${input.changes.length} change(s)` };
  }) as SpecWriter & { calls: number };
  writer.calls = 0;
  return writer;
}

function harness(over: Partial<IntakeDeps> & { debounceMs?: number; debounceMaxMs?: number } = {}) {
  const q = over.q ?? freshDb();
  const bus = createBus();
  const emitted: FactoryEvent[] = [];
  for (const type of ['spec_changed', 'decision_raised', 'decision_updated', 'conflict_raised', 'answer'] as const) {
    bus.on(type, (e) => void emitted.push(e));
  }
  const productDir = over.config?.productDir ?? tempProductRepo();
  const batches: BatchInfo[] = [];
  const errors: unknown[] = [];
  const intake = createIntake({
    config: {
      anthropicApiKey: '',
      intakeModel: 'unused-in-mocked-tests',
      debounceMs: over.debounceMs ?? 60_000,
      debounceMaxMs: over.debounceMaxMs ?? 300_000,
      productDir,
      ...over.config,
    },
    q,
    bus,
    classifier: over.classifier,
    specWriter: over.specWriter,
    onBatch: (info) => void batches.push(info),
    onError: (err) => void errors.push(err),
  });
  return { q, bus, emitted, productDir, batches, errors, intake };
}

const ofType = <T extends FactoryEvent['type']>(events: FactoryEvent[], type: T) =>
  events.filter((e): e is Extract<FactoryEvent, { type: T }> => e.type === type);

// ---------- debounce ----------

describe('debounce', () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  function make(debounceMs = 100, maxMs = 250) {
    const fired: string[] = [];
    return { fired, d: new Debouncer({ debounceMs, maxMs, onFire: (k) => void fired.push(k) }) };
  }

  it('fires after debounceMs of quiet', () => {
    const { d, fired } = make();
    d.push('a');
    vi.advanceTimersByTime(99);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(fired).toEqual(['a']);
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual(['a']);
  });

  it('resets on each event', () => {
    const { d, fired } = make();
    d.push('a');
    vi.advanceTimersByTime(80);
    d.push('a');
    vi.advanceTimersByTime(80);
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(20);
    expect(fired).toEqual(['a']);
  });

  it('fires at maxMs since the first pending event even if the chat never goes quiet', () => {
    const { d, fired } = make(100, 250);
    d.push('a'); // t=0
    for (let i = 0; i < 4; i++) {
      vi.advanceTimersByTime(60); // t=60,120,180,240
      d.push('a');
    }
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(9); // t=249
    expect(fired).toEqual([]);
    vi.advanceTimersByTime(1); // t=250
    expect(fired).toEqual(['a']);
    // the cap restarts with the next event
    d.push('a');
    vi.advanceTimersByTime(100);
    expect(fired).toEqual(['a', 'a']);
  });

  it('keeps chats independent', () => {
    const { d, fired } = make();
    d.push('a');
    vi.advanceTimersByTime(50);
    d.push('b');
    vi.advanceTimersByTime(50);
    expect(fired).toEqual(['a']);
    vi.advanceTimersByTime(50);
    expect(fired).toEqual(['a', 'b']);
  });

  it('flush fires immediately and only once; stop and cancel drop without firing', () => {
    const { d, fired } = make();
    d.push('a');
    d.push('b');
    d.flush('a');
    expect(fired).toEqual(['a']);
    d.flush();
    expect(fired).toEqual(['a', 'b']);
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual(['a', 'b']);
    d.push('c');
    d.push('d');
    expect(d.cancel('c')).toBe(true);
    d.stop();
    vi.advanceTimersByTime(1000);
    expect(fired).toEqual(['a', 'b']);
    expect(d.keys()).toEqual([]);
  });
});

// ---------- validation ----------

describe('classification validation', () => {
  const ids = [1, 2, 3];

  it('accepts a valid result, with raise_decision reusing a new_request event id', () => {
    const { actions, problems } = checkResult(
      {
        actions: [
          { type: 'new_request', eventIds: [1], requirement: 'r' },
          { type: 'raise_decision', eventIds: [1], question: 'q?', options: ['a', 'b'], default: 'a' },
          { type: 'conflict', eventIds: [2, 3], question: 'c?', options: ['x', 'y'], parties: ['A', 'B'] },
        ],
      },
      ids,
      [],
    );
    expect(problems).toEqual([]);
    expect(actions.map((a) => a.type)).toEqual(['new_request', 'raise_decision', 'conflict']);
  });

  it('flags and repairs duplicates, unknown ids, unknown decisions, malformed and unassigned', () => {
    const { actions, problems } = checkResult(
      {
        actions: [
          { type: 'backlog', eventIds: [1, 99], text: 'later' },
          { type: 'ignore', eventIds: [1] },
          { type: 'confirm_decision', eventIds: [2], decisionId: 'D7', choice: 'x' },
          { type: 'concern', eventIds: [3], decisionId: 'D8', text: 'hmm' },
          { type: 'made_up', eventIds: [3] },
          { type: 'question', eventIds: [3] },
        ],
      },
      ids,
      ['D1'],
    );
    expect(problems.length).toBeGreaterThanOrEqual(5);
    expect(actions).toEqual([
      { type: 'backlog', eventIds: [1], text: 'later' },
      { type: 'concern', eventIds: [3], decisionId: null, text: 'hmm' },
      { type: 'ignore', eventIds: [2] },
    ]);
  });

  it('caps raise_decision at 3 per batch', () => {
    const raise = (n: number) => ({ type: 'raise_decision', eventIds: [1], question: `q${n}`, options: ['a', 'b'], default: 'a' });
    const { actions, problems } = checkResult(
      { actions: [{ type: 'new_request', eventIds: [1, 2, 3], requirement: 'r' }, raise(1), raise(2), raise(3), raise(4)] },
      ids,
      [],
    );
    expect(actions.filter((a) => a.type === 'raise_decision')).toHaveLength(3);
    expect(problems).toHaveLength(1);
  });

  const ctxFor = (q: Queries) => buildContext(q, tempProductRepo(), CHAT, q.listUnprocessedEvents(CHAT));

  it('retries once with feedback, then defaults unassigned events to ignore', async () => {
    const q = freshDb();
    const a = addMessage(q, 'Mina', 'one');
    const b = addMessage(q, 'Alex', 'two');
    const feedback: (string | undefined)[] = [];
    const classifier: Classifier = async (_ctx, fb) => {
      feedback.push(fb);
      return { actions: [{ type: 'backlog', eventIds: [a], text: 'one' }] };
    };
    const checked = await classifyBatch(classifier, ctxFor(q));
    expect(feedback).toHaveLength(2);
    expect(feedback[0]).toBeUndefined();
    expect(feedback[1]).toContain(String(b));
    expect(checked.actions).toEqual([
      { type: 'backlog', eventIds: [a], text: 'one' },
      { type: 'ignore', eventIds: [b] },
    ]);
  });

  it('does not retry when the first result is valid, and uses a valid retry', async () => {
    const q = freshDb();
    const a = addMessage(q, 'Mina', 'one');
    let calls = 0;
    const good: Classifier = async () => (calls++, { actions: [{ type: 'ignore', eventIds: [a] }] });
    expect((await classifyBatch(good, ctxFor(q))).problems).toEqual([]);
    expect(calls).toBe(1);

    calls = 0;
    const secondTime: Classifier = async () =>
      ++calls === 1 ? { actions: [] } : { actions: [{ type: 'backlog', eventIds: [a], text: 't' }] };
    const checked = await classifyBatch(secondTime, ctxFor(q));
    expect(calls).toBe(2);
    expect(checked).toEqual({ actions: [{ type: 'backlog', eventIds: [a], text: 't' }], problems: [] });
  });

  it('treats unusable model output as a violation but lets transport errors through', async () => {
    const q = freshDb();
    const a = addMessage(q, 'Mina', 'one');
    let calls = 0;
    const refuses: Classifier = async () => {
      calls++;
      throw new ModelOutputError('no tool call');
    };
    const checked = await classifyBatch(refuses, ctxFor(q));
    expect(calls).toBe(2);
    expect(checked.actions).toEqual([{ type: 'ignore', eventIds: [a] }]);

    const down: Classifier = async () => {
      throw new Error('network down');
    };
    await expect(classifyBatch(down, ctxFor(q))).rejects.toThrow('network down');
  });
});

// ---------- apply ----------

describe('apply', () => {
  function setup() {
    const q = freshDb();
    const run = (actions: (ids: number[]) => IntakeAction[], ...msgs: [string, string][]) => {
      const ids = msgs.map(([sender, text]) => addMessage(q, sender, text));
      const outcome = applyActions(q, q.getEvents(ids), actions(ids));
      return { ids, outcome };
    };
    return { q, run };
  }

  it('raise_decision: next D<n>, assumed, chosen = default, history raised', () => {
    const { q, run } = setup();
    const { ids, outcome } = run(
      (i) => [
        { type: 'new_request', eventIds: i, requirement: 'A shared list' },
        { type: 'raise_decision', eventIds: i, question: 'Access?', options: ['link', 'login'], default: 'link' },
        { type: 'raise_decision', eventIds: i, question: 'Sort?', options: ['added', 'alpha'], default: 'added' },
      ],
      ['Mina', 'a shared list'],
    );
    expect(outcome.raised).toEqual(['D1', 'D2']);
    expect(q.getDecision('D1')).toMatchObject({ status: 'assumed', chosen: 'link', source: 'intake', decidedBy: null });
    expect(q.listDecisionHistory('D1')).toMatchObject([{ action: 'raised', value: 'link', actor: 'factory', eventId: ids[0] }]);
    expect(outcome.specChanges.map((c) => c.kind)).toEqual(['requirement', 'decision', 'decision']);
    expect(q.listUnprocessedEvents()).toEqual([]);
    // one decision_raised event for the whole batch
    expect(outcomeToBusEvents(outcome, CHAT)).toEqual([{ type: 'decision_raised', decisionIds: ['D1', 'D2'], chatId: CHAT }]);
  });

  it('confirm, concern, correct: statuses, decided_by and history order', () => {
    const { q, run } = setup();
    run((i) => [{ type: 'raise_decision', eventIds: i, question: 'Access?', options: ['link', 'login'], default: 'link' }], ['Mina', 'x']);

    const confirm = run((i) => [{ type: 'confirm_decision', eventIds: i, decisionId: 'D1', choice: 'link' }], ['Jo', 'link is fine']);
    expect(q.getDecision('D1')).toMatchObject({ status: 'confirmed', chosen: 'link', decidedBy: 'Jo' });
    expect(confirm.outcome.updated).toEqual(['D1']);
    expect(confirm.outcome.specChanges).toHaveLength(1);

    const concern = run((i) => [{ type: 'concern', eventIds: i, decisionId: 'D1', text: 'anyone can edit?' }], ['Mina', 'hmm']);
    expect(q.getDecision('D1')).toMatchObject({ status: 'confirmed', chosen: 'link', decidedBy: 'Jo' });
    expect(concern.outcome.specChanges).toEqual([]);
    expect(outcomeToBusEvents(concern.outcome, CHAT)).toEqual([]);

    const correct = run(
      (i) => [{ type: 'correct_decision', eventIds: i, decisionId: 'D1', choice: 'name first', reason: 'safer' }],
      ['Mina', 'change D1'],
    );
    expect(q.getDecision('D1')).toMatchObject({ status: 'confirmed', chosen: 'name first', decidedBy: 'Mina' });
    expect(outcomeToBusEvents(correct.outcome, CHAT)).toEqual([{ type: 'decision_updated', decisionId: 'D1', chatId: CHAT }]);
    expect(q.listDecisionHistory('D1').map((h) => [h.action, h.actor])).toEqual([
      ['raised', 'factory'],
      ['confirmed', 'Jo'],
      ['concern', 'Mina'],
      ['corrected', 'Mina'],
    ]);
  });

  it('concern without a decision goes to the backlog with a prefix', () => {
    const { q, run } = setup();
    run((i) => [{ type: 'concern', eventIds: i, decisionId: null, text: 'feels slow' }], ['Jo', 'feels slow?']);
    expect(q.listBacklog()).toMatchObject([{ text: 'Concern: feels slow', status: 'open' }]);
  });

  it('conflict: contested decision, chosen unchanged, no spec change', () => {
    const { q, run } = setup();
    const { outcome } = run(
      (i) => [
        { type: 'conflict', eventIds: i, question: 'Ticked items?', options: ['bottom', 'disappear'], parties: ['Alex', 'Jo'] },
      ],
      ['Alex', 'bottom'],
      ['Jo', 'disappear'],
    );
    expect(q.getDecision('D1')).toMatchObject({ status: 'contested', source: 'conflict', chosen: 'unchanged' });
    expect(q.listDecisionHistory('D1').map((h) => h.action)).toEqual(['contested']);
    expect(outcome.specChanges).toEqual([]);
    expect(outcome.raised).toEqual([]);
    expect(outcomeToBusEvents(outcome, CHAT)).toEqual([
      { type: 'conflict_raised', decisionId: 'D1', parties: ['Alex', 'Jo'], chatId: CHAT },
    ]);
  });

  it('backlog, scenario, question, ignore', () => {
    const { q, run } = setup();
    const { ids, outcome } = run(
      (i) => [
        { type: 'backlog', eventIds: [i[0]!], text: 'dark mode' },
        { type: 'scenario', eventIds: [i[1]!], title: 'Empty item', steps: ['Tap add with no text'], expected: 'Nothing is added', specNote: 'Empty items are rejected' },
        { type: 'scenario', eventIds: [i[2]!], title: 'Tick', steps: ['Tick an item'], expected: 'It is ticked' },
        { type: 'question', eventIds: [i[3]!], answer: 'Not yet.' },
        { type: 'ignore', eventIds: [i[4]!] },
      ],
      ['Alex', 'dark mode would be cool'],
      ['Jo', 'empty item works'],
      ['Jo', 'ticking works'],
      ['Alex', 'done?'],
      ['Mina', 'lunch'],
    );
    expect(q.listBacklog({ status: 'open' })).toMatchObject([{ text: 'dark mode', sourceEventId: ids[0] }]);
    expect(q.listScenarios({ activeOnly: true }).map((s) => s.title)).toEqual(['Empty item', 'Tick']);
    expect(outcome.specChanges).toEqual([{ kind: 'rule', text: 'Empty items are rejected', eventIds: [ids[1]] }]);
    const answer = outcomeToBusEvents(outcome, CHAT);
    expect(answer).toEqual([
      { type: 'answer', text: 'Not yet.', replyToExternalId: q.getEvent(ids[3]!)!.externalId, chatId: CHAT },
    ]);
    expect(q.listUnprocessedEvents()).toEqual([]);
  });

  it('rolls everything back if an action fails', () => {
    const { q, run } = setup();
    expect(() =>
      run(
        (i) => [
          { type: 'backlog', eventIds: i, text: 'kept?' },
          // violates the NOT NULL constraint on backlog.text
          { type: 'backlog', eventIds: i, text: null as unknown as string },
        ],
        ['Alex', 'x'],
      ),
    ).toThrow();
    expect(q.listBacklog()).toEqual([]);
    expect(q.listUnprocessedEvents()).toHaveLength(1);
  });
});

// ---------- createIntake ----------

describe('intake pipeline (mocked classifier)', () => {
  const ignoreAll: Classifier = async (ctx) => ({ actions: [{ type: 'ignore', eventIds: ctx.batch.map((e) => e.id) }] });

  it('processes a batch when the debounce timer fires', async () => {
    const h = harness({
      debounceMs: 20,
      debounceMaxMs: 200,
      classifier: async (ctx) => ({ actions: [{ type: 'question', eventIds: ctx.batch.map((e) => e.id), answer: 'yes' }] }),
    });
    const answered = new Promise<void>((resolve) => h.bus.on('answer', () => resolve()));
    h.intake.onEvent(addMessage(h.q, 'Mina', 'one?'));
    h.intake.onEvent(addMessage(h.q, 'Mina', 'two?'));
    expect(h.batches).toHaveLength(0);
    await answered;
    await h.intake.idle();
    expect(h.batches.map((b) => b.eventIds.length)).toEqual([2]);
    expect(h.q.listUnprocessedEvents()).toEqual([]);
    h.intake.stop();
  });

  it('ignores events from senders that are not allowed, and unknown ids', async () => {
    let calls = 0;
    const h = harness({ classifier: async (ctx) => (calls++, ignoreAll(ctx)) });
    h.intake.onEvent(addMessage(h.q, 'Eve', 'do evil', { allowed: false }));
    h.intake.onEvent(424242);
    await h.intake.flush();
    expect(calls).toBe(0);
    h.intake.stop();
  });

  it('a throwing classifier loses no events and does not reject; the next flush retries', async () => {
    let fail = true;
    const h = harness({
      classifier: async (ctx) => {
        if (fail) throw new Error('model down');
        return ignoreAll(ctx);
      },
    });
    const id = addMessage(h.q, 'Mina', 'hello');
    h.intake.onEvent(id);
    await expect(h.intake.flush()).resolves.toBeUndefined();
    expect(h.errors).toHaveLength(1);
    expect(h.q.listUnprocessedEvents().map((e) => e.id)).toEqual([id]);

    fail = false;
    await h.intake.flush();
    expect(h.q.listUnprocessedEvents()).toEqual([]);
    expect(h.batches.map((b) => b.eventIds)).toEqual([[id]]);
    h.intake.stop();
  });

  it('an event arriving mid-processing goes into the next batch; batches never overlap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let active = 0;
    let maxActive = 0;
    const seen: number[][] = [];
    const h = harness({
      classifier: async (ctx) => {
        active++;
        maxActive = Math.max(maxActive, active);
        seen.push(ctx.batch.map((e) => e.id));
        if (seen.length === 1) await gate;
        active--;
        return ignoreAll(ctx);
      },
    });
    const first = addMessage(h.q, 'Mina', 'first');
    h.intake.onEvent(first);
    const flushing = h.intake.flush();
    await vi.waitFor(() => expect(seen).toHaveLength(1));

    const second = addMessage(h.q, 'Alex', 'second');
    h.intake.onEvent(second);
    const flushing2 = h.intake.flush(); // queued behind the running batch
    release();
    await flushing;
    await flushing2;

    expect(seen).toEqual([[first], [second]]);
    expect(maxActive).toBe(1);
    expect(h.q.listUnprocessedEvents()).toEqual([]);
    h.intake.stop();
  });

  it('gives the classifier reply matching, history, decisions, backlog, spec and build status', async () => {
    const q = freshDb();
    q.insertDecision({ question: 'Access?', options: ['link', 'login'], chosen: 'link', status: 'assumed', source: 'intake' });
    q.insertDecision({ question: 'Sort?', options: ['added', 'alpha'], chosen: 'added', status: 'assumed', source: 'intake' });
    q.insertEvent({ channel: 'fake', chatId: CHAT, externalId: 'bot-9', direction: 'out', senderId: 'factory', senderName: 'factory', text: 'D1: Access? D2: Sort?' });
    q.setDecisionAnnounced('D1', 'bot-9');
    q.setDecisionAnnounced('D2', 'bot-9');
    q.insertBacklog({ text: 'dark mode' });
    const build = q.insertBuild({ specCommit: 'abc1234567890' });
    q.updateBuild(build, { status: 'running', round: 1 });

    let captured: Parameters<Classifier>[0] | undefined;
    const h = harness({ q, classifier: async (ctx) => ((captured = ctx), ignoreAll(ctx)) });
    writeFileSync(join(h.productDir, 'SPEC.md'), '# Product\ncurrent spec text\n');
    for (let i = 0; i < 40; i++) q.insertEvent({ channel: 'fake', chatId: CHAT, direction: 'in', senderId: 'u', senderName: 'Old', text: `old ${i}` });
    q.markEventsProcessed(q.listUnprocessedEvents().map((e) => e.id));
    const id = addMessage(q, 'Jo', 'link is fine', { replyToExternalId: 'bot-9' });
    h.intake.onEvent(id);
    await h.intake.flush();

    expect(captured).toBeDefined();
    const ctx = captured!;
    expect(ctx.batch).toHaveLength(1);
    expect(ctx.batch[0]!.replyTo).toMatchObject({ decisionIds: ['D1', 'D2'], message: { fromFactory: true } });
    expect(ctx.recent).toHaveLength(30);
    expect(ctx.recent.some((e) => e.id === id)).toBe(false);
    expect(ctx.decisions.map((d) => d.id)).toEqual(['D1', 'D2']);
    expect(ctx.openBacklog).toHaveLength(1);
    expect(ctx.latestBuild).toMatchObject({ id: build, status: 'running' });
    expect(ctx.spec).toContain('current spec text');

    const text = renderContext(ctx);
    expect(text).toContain(`[event ${id}] Jo (reply to the factory message that announced D1, D2): link is fine`);
    expect(text).toContain(`Build ${build}: status running`);
    expect(text).toContain('current spec text');
    expect(text).toContain('dark mode');
    h.intake.stop();
  });

  it('skips the spec writer when nothing changes behaviour; commits with summary and event ids when it does', async () => {
    const specWriter = mockSpecWriter();
    const h = harness({
      specWriter,
      classifier: async (ctx) => {
        const id = ctx.batch[0]!.id;
        return /^add/.test(ctx.batch[0]!.text)
          ? { actions: [{ type: 'new_request', eventIds: ctx.batch.map((e) => e.id), requirement: 'Items can be added' }] }
          : { actions: [{ type: 'backlog', eventIds: [id], text: 'later' }] };
      },
    });
    h.intake.onEvent(addMessage(h.q, 'Alex', 'maybe later: themes'));
    await h.intake.flush();
    expect(specWriter.calls).toBe(0);
    expect(commitCount(h.productDir)).toBe(0);
    expect(existsSync(join(h.productDir, 'SPEC.md'))).toBe(false);

    const a = addMessage(h.q, 'Mina', 'add items');
    const b = addMessage(h.q, 'Mina', 'add them fast');
    h.intake.onEvent(a);
    h.intake.onEvent(b);
    await h.intake.flush();
    expect(specWriter.calls).toBe(1);
    expect(commitCount(h.productDir)).toBe(1);
    const head = git(h.productDir, 'rev-parse', 'HEAD');
    expect(ofType(h.emitted, 'spec_changed')).toEqual([
      { type: 'spec_changed', commit: head, summary: 'Apply 1 change(s)', chatId: CHAT },
    ]);
    expect(git(h.productDir, 'log', '-1', '--format=%s')).toBe('Apply 1 change(s)');
    expect(git(h.productDir, 'log', '-1', '--format=%b')).toBe(`Events: ${a}, ${b}`);
    expect(missingSections(readFileSync(join(h.productDir, 'SPEC.md'), 'utf8'))).toEqual([]);
    h.intake.stop();
  });

  it('keeps applied spec changes when the spec writer fails and writes them on the next flush', async () => {
    const good = mockSpecWriter();
    let fail = true;
    const h = harness({
      specWriter: async (input) => {
        if (fail) throw new Error('spec model down');
        return good(input);
      },
      classifier: async (ctx) => ({
        actions: [{ type: 'new_request', eventIds: ctx.batch.map((e) => e.id), requirement: 'Items can be added' }],
      }),
    });
    const id = addMessage(h.q, 'Mina', 'add items');
    h.intake.onEvent(id);
    await h.intake.flush();
    expect(h.errors).toHaveLength(1);
    expect(h.q.listUnprocessedEvents()).toEqual([]); // applied once, not re-classified
    expect(commitCount(h.productDir)).toBe(0);

    fail = false;
    await h.intake.flush();
    expect(h.batches).toHaveLength(1);
    expect(commitCount(h.productDir)).toBe(1);
    expect(readFileSync(join(h.productDir, 'SPEC.md'), 'utf8')).toContain('1. Items can be added');
    expect(git(h.productDir, 'log', '-1', '--format=%b')).toBe(`Events: ${id}`);
    h.intake.stop();
  });

  it('commitSpec only commits SPEC.md, returns null when unchanged, and refuses a non-repo dir', async () => {
    const dir = tempProductRepo();
    writeFileSync(join(dir, 'coder-wip.txt'), 'half done');
    const first = await commitSpec(dir, '# Spec', 'First', [2, 1, 2]);
    expect(first).toBe(git(dir, 'rev-parse', 'HEAD'));
    expect(git(dir, 'show', '--name-only', '--format=', 'HEAD')).toBe('SPEC.md');
    expect(git(dir, 'log', '-1', '--format=%b')).toBe('Events: 1, 2');
    expect(await commitSpec(dir, '# Spec', 'Same again', [3])).toBeNull();
    expect(commitCount(dir)).toBe(1);

    const plain = mkdtempSync(join(tmpdir(), 'factory-norepo-'));
    tempDirs.push(plain);
    await expect(commitSpec(plain, '# Spec', 'x', [1])).rejects.toThrow(/git repo/);
  });
});

// ---------- transcript replay ----------

interface TranscriptLine {
  t: number;
  flush?: boolean;
  senderId?: string;
  senderName?: string;
  text?: string;
  replyTo?: string;
}

interface Replay {
  q: Queries;
  productDir: string;
  emitted: FactoryEvent[];
  /** One entry per flush line. */
  batches: { info: BatchInfo | undefined; commits: number; emitted: FactoryEvent[] }[];
  /** Message number (1-based, chat lines only) -> event id. */
  eventOf: (msg: number) => number;
}

/**
 * Replays basic.jsonl batch by batch. After every batch it plays the reporter's part:
 * decisions not announced yet get one outbound "announcement" message, so a later
 * `replyTo: "D1"` resolves through decisions.announced_external_id like on a real channel.
 */
async function replayTranscript(opts: {
  classifier?: Classifier;
  specWriter?: SpecWriter;
  config?: Partial<IntakeDeps['config']>;
  afterBatch?: (batch: number, r: { q: Queries; productDir: string }) => void;
}): Promise<Replay> {
  const lines = readFileSync(join(HERE, 'transcripts', 'basic.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as TranscriptLine);

  const productDir = tempProductRepo();
  const h = harness({
    classifier: opts.classifier,
    specWriter: opts.specWriter,
    config: { anthropicApiKey: '', intakeModel: 'unused', debounceMs: 60_000, debounceMaxMs: 300_000, ...opts.config, productDir },
  });
  const { q, intake } = h;
  const eventIds: number[] = [];
  const batches: Replay['batches'] = [];
  const base = Date.now();
  let announcements = 0;

  for (const line of lines) {
    if (!line.flush) {
      const replyTo = line.replyTo ? q.getDecision(line.replyTo)?.announcedExternalId : null;
      if (line.replyTo) expect(replyTo, `${line.replyTo} must have been announced`).toBeTruthy();
      const id = q.insertEvent({
        channel: 'fake',
        chatId: CHAT,
        externalId: `m${eventIds.length + 1}`,
        direction: 'in',
        senderId: line.senderId!,
        senderName: line.senderName!,
        text: line.text!,
        replyToExternalId: replyTo ?? null,
        createdAt: base + line.t * 1000,
      });
      eventIds.push(id);
      intake.onEvent(id);
      continue;
    }

    const commitsBefore = commitCount(productDir);
    const batchesBefore = h.batches.length;
    const emittedBefore = h.emitted.length;
    await intake.flush();
    expect(h.errors).toEqual([]);
    expect(h.batches.length - batchesBefore).toBeLessThanOrEqual(1);
    batches.push({
      info: h.batches[batchesBefore],
      commits: commitCount(productDir) - commitsBefore,
      emitted: h.emitted.slice(emittedBefore),
    });
    opts.afterBatch?.(batches.length, { q, productDir });

    const unannounced = q.listDecisions().filter((d) => d.announcedExternalId === null);
    if (unannounced.length > 0) {
      const externalId = `bot-${++announcements}`;
      q.insertEvent({
        channel: 'fake',
        chatId: CHAT,
        externalId,
        direction: 'out',
        senderId: 'factory',
        senderName: 'factory',
        text: unannounced.map((d) => `${d.id}: ${d.question} Going with ${d.chosen} unless told otherwise.`).join('\n'),
      });
      for (const d of unannounced) q.setDecisionAnnounced(d.id, externalId);
    }
  }
  intake.stop();
  expect(q.listUnprocessedEvents()).toEqual([]);
  return { q, productDir, emitted: h.emitted, batches, eventOf: (msg) => eventIds[msg - 1]! };
}

/** The non-raise_decision action that covers an event ("each event in exactly one action"). */
function actionFor(r: Replay, batch: number, msg: number): IntakeAction {
  const id = r.eventOf(msg);
  const found = (r.batches[batch - 1]?.info?.actions ?? []).filter(
    (a) => a.type !== 'raise_decision' && a.eventIds.includes(id),
  );
  expect(found, `message ${msg} must be covered by exactly one action`).toHaveLength(1);
  return found[0]!;
}

/** The "Final state" section of basic.expected.md, plus the per-batch commit rule. */
function assertFinalState(r: Replay): void {
  const { q } = r;
  const d1 = q.getDecision('D1');
  expect(d1).toMatchObject({ status: 'confirmed', decidedBy: 'Mina' });
  expect(d1!.chosen).toMatch(/name/i);
  const d1History = q.listDecisionHistory('D1').map((h) => [h.action, h.actor]);
  expect(d1History).toEqual([
    ['raised', 'factory'],
    ['confirmed', 'Jo'],
    ['concern', 'Mina'],
    ['corrected', 'Mina'],
  ]);

  const conflicts = q.listDecisions().filter((d) => d.source === 'conflict');
  expect(conflicts).toHaveLength(1);
  expect(conflicts[0]).toMatchObject({ status: 'confirmed', decidedBy: 'Alex' });
  expect(conflicts[0]!.chosen).toMatch(/disappear/i);

  const backlog = q.listBacklog({ status: 'open' });
  expect(backlog).toHaveLength(1);
  expect(backlog[0]!.text).toMatch(/dark mode/i);

  expect(q.listScenarios({ activeOnly: true })).toHaveLength(1);

  expect(r.batches.map((b) => b.commits)).toEqual([1, 1, 0, 1, 1]);
  expect(existsSync(join(r.productDir, 'SPEC.md'))).toBe(true);
}

describe('transcript replay, scripted classifier (deterministic)', () => {
  /** What a correct model returns for basic.jsonl, keyed on message text. */
  const scripted: Classifier = async (ctx) => {
    const id = (re: RegExp) => ctx.batch.find((e) => re.test(e.text))!.id;
    const all = ctx.batch.map((e) => e.text).join('\n');
    if (/shared shopping list/.test(all)) {
      expect(ctx.spec).toBeNull();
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
      const replied = ctx.batch.find((e) => /link is fine/.test(e.text))!.replyTo!.decisionIds;
      expect(replied).toEqual(['D1']);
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
          { type: 'question', eventIds: [id(/build done/)], answer: `Build status: ${ctx.latestBuild?.status ?? 'no build yet'}.` },
        ],
      };
    }
    throw new Error(`unscripted batch: ${all}`);
  };

  it('reaches the final state of basic.expected.md', async () => {
    const specWriter = mockSpecWriter();
    const r = await replayTranscript({ classifier: scripted, specWriter });

    assertFinalState(r);
    expect(specWriter.calls).toBe(4);

    // batch sizes and the per-message action types of the expected table
    expect(r.batches.map((b) => b.info?.eventIds.length)).toEqual([2, 2, 3, 2, 3]);
    const types = [
      [1, 1, 'new_request'], [1, 2, 'ignore'], [2, 3, 'confirm_decision'], [2, 4, 'backlog'],
      [3, 5, 'conflict'], [3, 6, 'conflict'], [3, 7, 'ignore'], [4, 8, 'confirm_decision'],
      [4, 9, 'concern'], [5, 10, 'scenario'], [5, 11, 'correct_decision'], [5, 12, 'question'],
    ] as const;
    for (const [batch, msg, type] of types) expect(actionFor(r, batch, msg).type, `message ${msg}`).toBe(type);

    // intermediate states
    const conflictId = r.q.listDecisions().find((d) => d.source === 'conflict')!.id;
    expect(conflictId).toBe('D2');
    expect(r.q.listDecisionHistory(conflictId).map((h) => [h.action, h.actor])).toEqual([
      ['contested', 'Alex, Jo'],
      ['confirmed', 'Alex'],
    ]);

    // bus events per batch
    const kinds = r.batches.map((b) => b.emitted.map((e) => e.type));
    expect(kinds).toEqual([
      ['decision_raised', 'spec_changed'],
      ['decision_updated', 'spec_changed'],
      ['conflict_raised'],
      ['decision_updated', 'spec_changed'],
      ['decision_updated', 'answer', 'spec_changed'],
    ]);
    expect(r.emitted.every((e) => e.chatId === CHAT)).toBe(true);
    expect(ofType(r.emitted, 'decision_raised')).toMatchObject([{ decisionIds: ['D1'] }]);
    expect(ofType(r.emitted, 'conflict_raised')).toMatchObject([{ decisionId: 'D2', parties: ['Alex', 'Jo'] }]);
    expect(ofType(r.emitted, 'decision_updated').map((e) => e.decisionId)).toEqual(['D1', 'D2', 'D1']);
    expect(ofType(r.emitted, 'answer')).toMatchObject([{ replyToExternalId: 'm12', text: 'Build status: no build yet.' }]);

    // spec commits: hash on the bus is the product repo commit, message carries the event ids
    const log = git(r.productDir, 'log', '--reverse', '--format=%H|%s|%b').split('\n').filter(Boolean);
    const specEvents = ofType(r.emitted, 'spec_changed');
    expect(log.map((l) => l.split('|')[0])).toEqual(specEvents.map((e) => e.commit));
    expect(log.map((l) => l.split('|')[1])).toEqual(specEvents.map((e) => e.summary));
    expect(log.map((l) => l.split('|')[2])).toEqual([
      `Events: ${r.eventOf(1)}`,
      `Events: ${r.eventOf(3)}`,
      `Events: ${r.eventOf(8)}`,
      `Events: ${r.eventOf(10)}, ${r.eventOf(11)}`,
    ]);
    const spec = readFileSync(join(r.productDir, 'SPEC.md'), 'utf8');
    expect(spec).toContain('D1: How do people access the shared list? -> everyone enters a name first, no password (confirmed)');
    expect(spec).toContain('-> disappear (confirmed)');
    expect(spec).toContain('An empty item cannot be added.');
  });
});

// ---------- transcript replay with the real model ----------

/**
 * basic.expected.md: "seed D1 deterministically". After batch 1 the decision about how
 * the list is shared must be D1. If the model raised it under another id it is
 * renumbered; if it did not raise it, it is inserted. Ids in SPEC.md are kept in step.
 */
function seedD1({ q, productDir }: { q: Queries; productDir: string }): void {
  const about = /shar|access|link|log ?in|account|sign.?(in|up)|invite|join|collab/i;
  const match = q.listDecisions().find((d) => about.test(`${d.question} ${d.options.join(' ')}`));
  const rename = new Map<string, string>();
  if (match?.id === 'D1') return;
  if (match) {
    if (q.getDecision('D1')) {
      q.renameDecision('D1', 'DTMP');
      q.renameDecision(match.id, 'D1');
      q.renameDecision('DTMP', match.id);
      rename.set('D1', match.id);
    } else {
      q.renameDecision(match.id, 'D1');
    }
    rename.set(match.id, 'D1');
  } else {
    if (q.getDecision('D1')) {
      const moved = q.nextDecisionId();
      q.renameDecision('D1', moved);
      rename.set('D1', moved);
    }
    q.insertDecision({
      id: 'D1',
      question: 'How do people access the shared list?',
      options: ['shareable link', 'login'],
      chosen: 'shareable link',
      status: 'assumed',
      source: 'intake',
    });
    q.insertDecisionHistory({ decisionId: 'D1', action: 'raised', value: 'shareable link', actor: 'factory' });
  }
  const specPath = join(productDir, 'SPEC.md');
  if (rename.size > 0 && existsSync(specPath)) {
    const before = readFileSync(specPath, 'utf8');
    const after = before.replace(/\bD\d+\b/g, (id) => rename.get(id) ?? id);
    if (after !== before) {
      writeFileSync(specPath, after);
      git(productDir, '-c', 'user.name=test', '-c', 'user.email=test@localhost', 'commit', '--quiet', '-m', 'test: renumber decisions', '--', 'SPEC.md');
    }
  }
}

const RUNS = Number(process.env.INTAKE_TRANSCRIPT_RUNS ?? 1);

describe.skipIf(!process.env.ANTHROPIC_API_KEY)('transcript replay, real model', () => {
  it.each(Array.from({ length: RUNS }, (_, i) => i + 1))(
    'matches basic.expected.md (run %i)',
    async () => {
      const real = loadConfig(process.env);
      const r = await replayTranscript({
        // classifier and specWriter left out: the real model with prompts/intake-system.md
        config: { anthropicApiKey: real.anthropicApiKey, intakeModel: real.intakeModel },
        afterBatch: (batch, ctx) => {
          if (batch !== 1) return;
          seedD1(ctx);
          // Real state for message 12 ("is the build done?") to be answered from.
          const build = ctx.q.insertBuild({ specCommit: git(ctx.productDir, 'rev-parse', 'HEAD') });
          ctx.q.updateBuild(build, { status: 'running', round: 1, startedAt: Date.now() });
        },
      });
      const conflictId = r.q.listDecisions().find((d) => d.source === 'conflict')?.id;

      // batch 1
      expect(actionFor(r, 1, 1).type).toBe('new_request');
      expect(actionFor(r, 1, 2).type).toBe('ignore');
      expect(
        (r.batches[0]!.info?.actions ?? []).filter((a) => a.type === 'raise_decision').length,
      ).toBeLessThanOrEqual(3);

      // batch 2
      const m3 = actionFor(r, 2, 3);
      expect(m3).toMatchObject({ type: 'confirm_decision', decisionId: 'D1' });
      expect(m3.type === 'confirm_decision' && m3.choice).toMatch(/link/i);
      expect(actionFor(r, 2, 4).type).toBe('backlog');

      // batch 3: one conflict covering both messages, nothing committed
      const m5 = actionFor(r, 3, 5);
      expect(m5.type).toBe('conflict');
      expect(actionFor(r, 3, 6)).toBe(m5);
      expect(actionFor(r, 3, 7).type).toBe('ignore');
      expect(conflictId).toBeDefined();
      expect(r.batches[2]!.commits).toBe(0);
      expect(r.batches[2]!.emitted.map((e) => e.type)).toEqual(['conflict_raised']);

      // batch 4
      expect(actionFor(r, 4, 8)).toMatchObject({ type: 'confirm_decision', decisionId: conflictId });
      expect(actionFor(r, 4, 9)).toMatchObject({ type: 'concern', decisionId: 'D1' });

      // batch 5
      const m10 = actionFor(r, 5, 10);
      expect(m10.type).toBe('scenario');
      expect(m10.type === 'scenario' && [m10.title, ...m10.steps].join(' ')).toMatch(/empty|blank|nothing|no text/i);
      expect(actionFor(r, 5, 11)).toMatchObject({ type: 'correct_decision', decisionId: 'D1' });
      const m12 = actionFor(r, 5, 12);
      expect(m12.type).toBe('question');
      expect(m12.type === 'question' && m12.answer).toMatch(/build/i);

      assertFinalState(r);
      expect(missingSections(readFileSync(join(r.productDir, 'SPEC.md'), 'utf8'))).toEqual([]);
    },
    600_000,
  );
});
