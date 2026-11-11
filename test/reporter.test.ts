import { describe, expect, it } from 'vitest';
import { createBus } from '../src/bus.js';
import { createQueries, openDb } from '../src/db/index.js';
import { createReporter, formatScore } from '../src/reporter/index.js';
import type { FactoryEvent, OutboundMessage } from '../src/types.js';

const HOUR = 60 * 60 * 1000;
const CHAT = 'chat-1';

function setup(opts: { limit?: number } = {}) {
  const q = createQueries(openDb(':memory:'));
  const bus = createBus();
  const sent: OutboundMessage[] = [];
  const logs: string[] = [];
  const clock = { now: 1_000_000 };
  const timers: Array<{ fn: () => void; at: number; cancelled: boolean }> = [];
  let nextId = 100;
  let failNext = 0;
  const channel = {
    name: 'test',
    send: async (m: OutboundMessage) => {
      if (failNext > 0) {
        failNext--;
        throw new Error('channel down');
      }
      sent.push(m);
      return { externalId: String(nextId++) };
    },
  };
  const reporter = createReporter({
    config: { maxOutboundPerHour: opts.limit ?? 12 },
    q,
    bus,
    channel,
    now: () => clock.now,
    setTimer: (fn, ms) => {
      const t = { fn, at: clock.now + ms, cancelled: false };
      timers.push(t);
      return () => {
        t.cancelled = true;
      };
    },
    log: (l) => void logs.push(l),
  });
  /** Emit and wait until the reporter has dealt with it. */
  const emit = async (e: FactoryEvent) => {
    bus.emit(e);
    await bus.settled();
    await reporter.drain();
  };
  /** Move the clock and fire due timers. */
  const advance = async (ms: number) => {
    clock.now += ms;
    for (const t of timers.filter((x) => !x.cancelled && x.at <= clock.now)) {
      t.cancelled = true;
      t.fn();
    }
    await reporter.drain();
  };
  const decision = (id: string, question: string, options: string[], chosen: string, status: 'assumed' | 'confirmed' | 'contested' = 'assumed') => {
    q.insertDecision({ id, question, options, chosen, status, source: status === 'contested' ? 'conflict' : 'intake' });
    q.insertDecisionHistory({ decisionId: id, action: status === 'contested' ? 'contested' : 'raised', value: chosen, actor: 'factory' });
  };
  return { q, bus, sent, logs, clock, timers, reporter, emit, advance, decision, failNextSend: (n = 1) => void (failNext = n) };
}

const texts = (s: { sent: OutboundMessage[] }) => s.sent.map((m) => m.text);

describe('reporter formats', () => {
  it('decision: one line, stored outbound, announcement id saved', async () => {
    const s = setup();
    s.decision('D7', 'Guest mode or login?', ['guest', 'login'], 'guest');
    await s.emit({ type: 'decision_raised', decisionIds: ['D7'], chatId: CHAT });

    expect(texts(s)).toEqual(['D7: Guest mode or login? Going with guest unless told otherwise.']);
    expect(s.q.getDecision('D7')?.announcedExternalId).toBe('100');
    expect(s.q.listEvents({ direction: 'out' })).toMatchObject([
      {
        channel: 'test',
        chatId: CHAT,
        externalId: '100',
        direction: 'out',
        senderId: 'factory',
        senderName: 'factory',
        text: 'D7: Guest mode or login? Going with guest unless told otherwise.',
        createdAt: 1_000_000,
      },
    ]);
  });

  it('decisions raised together go out as one message and share its id', async () => {
    const s = setup();
    s.decision('D1', 'How do people access the shared list', ['shareable link', 'login'], 'shareable link');
    s.decision('D2', 'Where do ticked items go?', ['bottom', 'stay'], 'stay.');
    s.decision('D3', 'Contested one?', ['a', 'b'], 'a', 'contested');
    await s.emit({ type: 'decision_raised', decisionIds: ['D1', 'D2', 'D3', 'D404'], chatId: CHAT });

    expect(texts(s)).toEqual([
      'D1: How do people access the shared list? Going with shareable link unless told otherwise.\n' +
        'D2: Where do ticked items go? Going with stay unless told otherwise.',
    ]);
    expect(s.q.getDecision('D1')?.announcedExternalId).toBe('100');
    expect(s.q.getDecision('D2')?.announcedExternalId).toBe('100');
    expect(s.q.getDecision('D3')?.announcedExternalId).toBeNull(); // conflict_raised announces it
    expect(s.q.listDecisionsByAnnouncedExternalId('100').map((d) => d.id)).toEqual(['D1', 'D2']);
  });

  it('conflict: names the parties, takes options from the decision, and is replyable', async () => {
    const s = setup();
    s.decision('D9', 'ticked items', ['bottom', 'disappear'], 'bottom', 'contested');
    await s.emit({ type: 'conflict_raised', decisionId: 'D9', parties: ['Alex', 'Jo'], chatId: CHAT });

    expect(texts(s)).toEqual([
      'Alex and Jo disagree on D9 (ticked items: bottom vs disappear). Which one? Keeping current behaviour for now.',
    ]);
    expect(s.q.getDecisionByAnnouncedExternalId('100')?.id).toBe('D9');
  });

  it('conflict with three parties and a question mark', async () => {
    const s = setup();
    s.decision('D2', 'Where should ticked items go?', ['bottom', 'disappear', 'stay'], 'stay', 'contested');
    await s.emit({ type: 'conflict_raised', decisionId: 'D2', parties: ['Alex', 'Jo', 'Mina'], chatId: CHAT });
    expect(texts(s)).toEqual([
      'Alex, Jo and Mina disagree on D2 (Where should ticked items go: bottom vs disappear vs stay). Which one? Keeping current behaviour for now.',
    ]);
  });

  it('decision_updated: acknowledges confirm and correction, and notes a concern without changing anything', async () => {
    const s = setup();
    s.decision('D1', 'Link or login?', ['shareable link', 'login'], 'shareable link');

    s.q.updateDecision('D1', { status: 'confirmed', decidedBy: 'Jo' });
    s.q.insertDecisionHistory({ decisionId: 'D1', action: 'confirmed', value: 'shareable link', actor: 'Jo' });
    await s.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });

    s.q.insertDecisionHistory({ decisionId: 'D1', action: 'concern', value: 'anyone with it can edit?', actor: 'Mina' });
    await s.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });

    s.q.updateDecision('D1', { chosen: 'everyone enters a name first, no password', decidedBy: 'Mina' });
    s.q.insertDecisionHistory({ decisionId: 'D1', action: 'corrected', value: 'name first', actor: 'Mina' });
    await s.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });

    // A repeated event with no new history says nothing.
    await s.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });

    expect(texts(s)).toEqual([
      'D1 confirmed: shareable link (Jo).',
      "Noted Mina's concern about D1. Keeping shareable link unless someone says to change it.",
      'D1 is now: everyone enters a name first, no password (Mina).',
    ]);
  });

  it('decision_updated: a change in the same batch as a concern is reported as the change', async () => {
    const s = setup();
    s.decision('D1', 'Link or login?', ['link', 'login'], 'link');
    s.q.insertDecisionHistory({ decisionId: 'D1', action: 'corrected', value: 'login', actor: 'Alex' });
    s.q.insertDecisionHistory({ decisionId: 'D1', action: 'concern', value: 'hmm', actor: 'Mina' });
    s.q.updateDecision('D1', { chosen: 'login', status: 'confirmed', decidedBy: 'Alex' });
    s.bus.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });
    await s.emit({ type: 'decision_updated', decisionId: 'D1', chatId: CHAT });
    expect(texts(s)).toEqual(['D1 is now: login (Alex).']);
  });

  it('build pass: url, passed/total from the build report, change summary', async () => {
    const s = setup();
    const id = s.q.insertBuild({ specCommit: 'abc' });
    s.q.updateBuild(id, {
      status: 'passed',
      round: 2,
      score: 0.9,
      report: {
        score: 0.9,
        smokeOk: true,
        results: Array.from({ length: 10 }, (_, i) => ({ scenarioId: i + 1, pass: i !== 0, observed: 'ok' })),
      },
    });
    await s.emit({
      type: 'build_finished',
      buildId: id,
      status: 'passed',
      score: 0.9,
      previewUrl: 'http://localhost:4173',
      failures: [],
      summary: 'Ticked items disappear.',
      chatId: CHAT,
    });
    expect(texts(s)).toEqual(['Build 1 is live: http://localhost:4173. Score 9/10. Changed: Ticked items disappear.']);
  });

  it('build pass score falls back to a percentage', () => {
    const s = setup();
    const id = s.q.insertBuild({ specCommit: 'abc' });
    expect(formatScore(s.q.getBuild(id), 0.85)).toBe('Score 85%');
    expect(formatScore(undefined, null)).toBeNull();
    s.q.updateBuild(id, { score: 1, report: { score: 1, smokeOk: true, results: [] } });
    expect(formatScore(s.q.getBuild(id), 1)).toBe('Score 100% (smoke check only, no scenarios yet)');
  });

  it('build fail: rounds from the build row, short failures', async () => {
    const s = setup();
    const id = s.q.insertBuild({ specCommit: 'abc' });
    s.q.updateBuild(id, { status: 'failed', round: 3 });
    await s.emit({
      type: 'build_finished',
      buildId: id,
      status: 'failed',
      score: 0.5,
      previewUrl: null,
      failures: ['Empty item was added to the list.', `Ticked item stayed visible ${'x'.repeat(200)}`, 'c', 'd', 'e'],
      summary: 'whatever',
      chatId: CHAT,
    });
    const text = texts(s)[0] as string;
    expect(text.startsWith('Build 1 failed after 3 rounds. Stuck on: Empty item was added to the list; Ticked item stayed visible x')).toBe(true);
    expect(text.endsWith('…; c; +2 more.')).toBe(true);
    expect(text.length).toBeLessThan(320);
  });

  it('says nothing for stale builds, build_started and spec_changed', async () => {
    const s = setup();
    const id = s.q.insertBuild({ specCommit: 'abc' });
    await s.emit({ type: 'build_started', buildId: id, chatId: CHAT });
    await s.emit({ type: 'spec_changed', commit: 'abc', summary: 'x', chatId: CHAT });
    await s.emit({ type: 'build_finished', buildId: id, status: 'stale', score: 1, previewUrl: 'http://x', failures: [], summary: 'x', chatId: CHAT });
    expect(s.sent).toEqual([]);
    expect(s.q.listEvents()).toEqual([]);
  });

  it('answer: sent as a reply and stored with the reply id', async () => {
    const s = setup();
    await s.emit({ type: 'answer', text: 'Build 3 is still running.', replyToExternalId: '55', chatId: CHAT });
    await s.emit({ type: 'answer', text: 'No reply id here.', chatId: CHAT });
    expect(s.sent).toEqual([
      { chatId: CHAT, text: 'Build 3 is still running.', replyToExternalId: '55' },
      { chatId: CHAT, text: 'No reply id here.' },
    ]);
    expect(s.q.listEvents({ direction: 'out' }).map((e) => e.replyToExternalId)).toEqual(['55', null]);
  });
});

describe('reporter queue', () => {
  it('keeps event order even when sends are slow, and drain waits for them', async () => {
    const q = createQueries(openDb(':memory:'));
    const bus = createBus();
    const sent: string[] = [];
    let n = 0;
    const reporter = createReporter({
      config: { maxOutboundPerHour: 12 },
      q,
      bus,
      channel: {
        name: 'test',
        send: async (m) => {
          // The first send is the slowest.
          await new Promise((r) => setTimeout(r, n++ === 0 ? 30 : 1));
          sent.push(m.text);
          return { externalId: String(n) };
        },
      },
    });
    bus.emit({ type: 'answer', text: 'first', chatId: CHAT });
    bus.emit({ type: 'answer', text: 'second', chatId: CHAT });
    bus.emit({ type: 'answer', text: 'third', chatId: CHAT });
    expect(sent).toEqual([]);
    await reporter.drain();
    expect(sent).toEqual(['first', 'second', 'third']);
    reporter.stop();
  });

  it('a failed send is logged, does not wedge the queue, and the message goes out with the next one', async () => {
    const s = setup();
    s.decision('D1', 'Link or login?', [], 'link');
    s.failNextSend();
    await s.emit({ type: 'decision_raised', decisionIds: ['D1'], chatId: CHAT });
    expect(s.sent).toEqual([]);
    expect(s.logs.join('\n')).toMatch(/send failed.*channel down/);
    expect(s.q.listEvents()).toEqual([]);
    expect(s.q.getDecision('D1')?.announcedExternalId).toBeNull();

    s.failNextSend();
    await s.emit({ type: 'answer', text: 'lost answer', chatId: CHAT });
    await s.emit({ type: 'answer', text: 'still alive', chatId: CHAT });
    expect(texts(s)).toEqual(['still alive']);

    const id = s.q.insertBuild({ specCommit: 'abc' });
    await s.emit({ type: 'build_finished', buildId: id, status: 'passed', score: null, previewUrl: 'http://x', failures: [], summary: '', chatId: CHAT });
    expect(texts(s)[1]).toBe('D1: Link or login? Going with link unless told otherwise.\nBuild 1 is live: http://x.');
    expect(s.q.getDecision('D1')?.announcedExternalId).toBe('101');
  });
});

describe('reporter noise limit', () => {
  const passed = (buildId: number): FactoryEvent => ({
    type: 'build_finished',
    buildId,
    status: 'passed',
    score: null,
    previewUrl: `http://x/${buildId}`,
    failures: [],
    summary: '',
    chatId: CHAT,
  });

  it('holds back messages over the limit and merges them into the next allowed send', async () => {
    const s = setup({ limit: 2 });
    s.decision('D5', 'Dark mode?', ['yes', 'no'], 'no');
    s.decision('D6', 'Sort order?', ['a-z', 'added'], 'added');

    await s.emit(passed(1));
    s.clock.now += 10 * 60 * 1000;
    await s.emit(passed(2));
    expect(s.sent).toHaveLength(2);

    // Over the limit: held, nothing sent, nothing stored, decision not yet announced.
    await s.emit(passed(3));
    await s.emit({ type: 'decision_raised', decisionIds: ['D5'], chatId: CHAT });
    await s.emit({ type: 'decision_raised', decisionIds: ['D6'], chatId: CHAT });
    expect(s.sent).toHaveLength(2);
    expect(s.reporter.heldCount()).toBe(3);
    expect(s.q.listEvents({ direction: 'out' })).toHaveLength(2);
    expect(s.q.getDecision('D5')?.announcedExternalId).toBeNull();

    // Not yet an hour since the first send.
    await s.advance(49 * 60 * 1000);
    expect(s.sent).toHaveLength(2);

    // The first send leaves the window: everything held goes out as ONE message.
    await s.advance(2 * 60 * 1000);
    expect(s.sent).toHaveLength(3);
    expect(s.sent[2]?.text).toBe(
      'Build 3 is live: http://x/3.\n' +
        'D5: Dark mode? Going with no unless told otherwise.\n' +
        'D6: Sort order? Going with added unless told otherwise.',
    );
    expect(s.reporter.heldCount()).toBe(0);
    // Delayed announcements still get linked for reply matching.
    expect(s.q.getDecision('D5')?.announcedExternalId).toBe('102');
    expect(s.q.getDecision('D6')?.announcedExternalId).toBe('102');
    expect(s.q.listEvents({ direction: 'out' })).toHaveLength(3);

    // The merged message used one slot; the window is full again (sends at +10min and +61min).
    await s.emit(passed(4));
    expect(s.sent).toHaveLength(3);
    await s.advance(10 * 60 * 1000);
    expect(s.sent).toHaveLength(4);
  });

  it('answers always go, and do not use up the allowance', async () => {
    const s = setup({ limit: 1 });
    await s.emit({ type: 'answer', text: 'a1', chatId: CHAT });
    await s.emit({ type: 'answer', text: 'a2', chatId: CHAT });
    await s.emit(passed(1)); // first unprompted message: allowed despite two answers
    await s.emit(passed(2)); // held
    await s.emit({ type: 'answer', text: 'a3', replyToExternalId: '9', chatId: CHAT });
    expect(texts(s)).toEqual(['a1', 'a2', 'Build 1 is live: http://x/1.', 'a3']);
    expect(s.reporter.heldCount()).toBe(1);
  });

  it('counts per chat', async () => {
    const s = setup({ limit: 1 });
    await s.emit(passed(1));
    await s.emit({ ...passed(2), chatId: 'chat-2' });
    await s.emit(passed(3));
    expect(s.sent.map((m) => m.chatId)).toEqual([CHAT, 'chat-2']);
  });

  it('after a restart, counts what the log says was sent in the last hour', async () => {
    const s = setup({ limit: 1 });
    const out = { channel: 'test', chatId: CHAT, direction: 'out' as const, senderId: 'factory', senderName: 'factory' };
    s.q.insertEvent({ ...out, externalId: '1', text: 'old', createdAt: s.clock.now - 2 * HOUR });
    s.q.insertEvent({ ...out, externalId: '2', text: 'an answer', replyToExternalId: '0', createdAt: s.clock.now - 1000 });
    await s.emit(passed(1));
    expect(s.sent).toHaveLength(1); // neither the old message nor the answer counted
    s.reporter.stop();

    const s2 = setup({ limit: 1 });
    s2.q.insertEvent({ ...out, externalId: '1', text: 'recent', createdAt: s2.clock.now - 30 * 60 * 1000 });
    await s2.emit(passed(1));
    expect(s2.sent).toHaveLength(0);
    await s2.advance(31 * 60 * 1000);
    expect(s2.sent).toHaveLength(1);
  });

  it('stop() cancels timers and ignores later events', async () => {
    const s = setup({ limit: 1 });
    await s.emit(passed(1));
    await s.emit(passed(2));
    expect(s.timers.filter((t) => !t.cancelled)).toHaveLength(1);
    s.reporter.stop();
    expect(s.timers.filter((t) => !t.cancelled)).toHaveLength(0);
    expect(s.logs.join('\n')).toMatch(/1 held message/);
    await s.emit({ type: 'answer', text: 'late', chatId: CHAT });
    expect(s.sent).toHaveLength(1);
  });
});
