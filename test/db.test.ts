import { describe, expect, it } from 'vitest';
import { createBus } from '../src/bus.js';
import { isAllowedSender, loadConfig } from '../src/config.js';
import { createQueries, openDb } from '../src/db/index.js';

function fresh() {
  return createQueries(openDb(':memory:'));
}

describe('db queries', () => {
  it('stores events and tracks processing', () => {
    const q = fresh();
    const a = q.insertEvent({ channel: 'fake', chatId: 'c', direction: 'in', senderId: 'u1', senderName: 'Mina', text: 'hi', externalId: 'm1' });
    const b = q.insertEvent({ channel: 'fake', chatId: 'c', direction: 'in', senderId: 'x', senderName: 'X', text: 'no', allowed: false });
    q.insertEvent({ channel: 'fake', chatId: 'c', direction: 'out', senderId: 'factory', senderName: 'factory', text: 'yo' });
    expect(q.listUnprocessedEvents('c').map((e) => e.id)).toEqual([a]);
    expect(q.getEvent(b)?.allowed).toBe(false);
    expect(q.getEventByExternalId('c', 'm1')?.id).toBe(a);
    q.markEventsProcessed([a]);
    expect(q.listUnprocessedEvents()).toEqual([]);
    expect(q.listRecentEvents('c', 2).map((e) => e.direction)).toEqual(['in', 'out']);
    expect(q.listOutboundEventsSince('c', 0)).toHaveLength(1);
  });

  it('numbers, updates and renames decisions with history', () => {
    const q = fresh();
    const d1 = q.insertDecision({ question: 'a?', options: ['x', 'y'], chosen: 'x', status: 'assumed', source: 'intake' });
    const d2 = q.insertDecision({ question: 'b?', options: ['p', 'q'], chosen: 'p', status: 'assumed', source: 'coder' });
    expect([d1, d2]).toEqual(['D1', 'D2']);
    q.insertDecisionHistory({ decisionId: d2, action: 'raised', value: 'p', actor: 'factory' });
    q.updateDecision(d2, { status: 'confirmed', decidedBy: 'Jo', announcedExternalId: '7' });
    expect(q.getDecisionByAnnouncedExternalId('7')?.id).toBe('D2');
    q.renameDecision('D2', 'D9');
    expect(q.getDecision('D2')).toBeUndefined();
    expect(q.getDecision('D9')).toMatchObject({ status: 'confirmed', decidedBy: 'Jo', options: ['p', 'q'] });
    expect(q.listDecisionHistory('D9')).toHaveLength(1);
    expect(q.nextDecisionId()).toBe('D10');
  });

  it('stores backlog, scenarios and builds', () => {
    const q = fresh();
    q.insertBacklog({ text: 'dark mode' });
    expect(q.listBacklog({ status: 'open' })).toHaveLength(1);
    const s = q.insertScenario({ title: 't', steps: ['a', 'b'], expected: 'e' });
    expect(q.listScenarios({ activeOnly: true })[0]?.steps).toEqual(['a', 'b']);
    q.setScenarioActive(s, false);
    expect(q.listScenarios({ activeOnly: true })).toEqual([]);
    const b = q.insertBuild({ specCommit: 'abc' });
    const report = { results: [], score: 1, smokeOk: true };
    q.updateBuild(b, { status: 'passed', score: 1, report, round: 1 });
    expect(q.latestBuild()).toMatchObject({ status: 'passed', score: 1, report, specCommit: 'abc' });
  });

  it('rolls back a failed transaction', () => {
    const q = fresh();
    expect(() =>
      q.transaction(() => {
        q.insertBacklog({ text: 'x' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(q.listBacklog()).toEqual([]);
  });
});

describe('bus', () => {
  it('delivers typed events, isolates failures and waits for async handlers', async () => {
    const errors: unknown[] = [];
    const bus = createBus((err) => errors.push(err));
    const seen: string[] = [];
    bus.on('answer', () => {
      throw new Error('bad handler');
    });
    bus.on('answer', async (e) => {
      await new Promise((r) => setTimeout(r, 5));
      seen.push(e.text);
    });
    bus.emit({ type: 'answer', text: 'hello', chatId: 'c' });
    expect(seen).toEqual([]);
    await bus.settled();
    expect(seen).toEqual(['hello']);
    expect(errors).toHaveLength(1);
  });
});

describe('config', () => {
  it('applies defaults and parses the allowlist', () => {
    const c = loadConfig({ ALLOWED_SENDERS: 'u1, u2' });
    expect(c).toMatchObject({ channel: 'fake', debounceMs: 90000, debounceMaxMs: 300000, maxRounds: 3, passThreshold: 0.8, maxOutboundPerHour: 12 });
    expect(isAllowedSender(c, 'u2')).toBe(true);
    expect(isAllowedSender(c, 'u9')).toBe(false);
    expect(isAllowedSender(loadConfig({ ALLOWED_SENDERS: '*' }), 'anyone')).toBe(true);
    expect(() => loadConfig({ CHANNEL: 'sms' })).toThrow();
  });
});
