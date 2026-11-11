import type { Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { Bus, Channel } from '../types.js';
import {
  formatBuildFailed,
  formatBuildPassed,
  formatConflict,
  formatDecisionUpdate,
  formatDecisions,
} from './format.js';

export * from './format.js';

const HOUR_MS = 60 * 60 * 1000;

/** Schedules `fn` after `ms`; returns a cancel function. */
export type SetTimer = (fn: () => void, ms: number) => () => void;

export interface ReporterDeps {
  config: Pick<Config, 'maxOutboundPerHour'>;
  q: Queries;
  bus: Bus;
  channel: Pick<Channel, 'name' | 'send'>;
  now?: () => number;
  /** For tests. Default: an unref'd setTimeout, so it never keeps the process alive. */
  setTimer?: SetTimer;
  log?: (line: string) => void;
}

export interface Reporter {
  /** Resolves when every message that may be sent now has been sent and recorded.
   *  Messages held back by the noise limit are not waited for. */
  drain(): Promise<void>;
  /** Cancels timers and stops reacting to bus events. Held messages are dropped (logged). */
  stop(): void;
  /** Number of messages currently held back by the noise limit. */
  heldCount(): number;
}

interface Outgoing {
  chatId: string;
  text: string;
  replyToExternalId?: string;
  /** Decisions this message announces; they get its externalId for reply matching. */
  decisionIds: string[];
  /** Answers to direct questions: always sent, never counted against the limit. */
  exempt: boolean;
}

const defaultSetTimer: SetTimer = (fn, ms) => {
  const t = setTimeout(fn, ms);
  t.unref();
  return () => clearTimeout(t);
};

/**
 * Turns FactoryEvents into chat messages.
 *
 * What is sent:
 * - decision_raised   one message for the whole event, one line per decision
 * - conflict_raised   the "X and Y disagree on D9 ..." question
 * - decision_updated  a one-line acknowledgement (confirm, correction, or concern noted)
 * - build_finished    passed and failed only
 * - answer            as a reply to the question when its message id is known
 * Not sent: spec_changed, build_started, build_finished with any other status (stale).
 *
 * Noise limit: at most `maxOutboundPerHour` unprompted messages per chat in any trailing
 * hour. Answers always go and do not use up the allowance. Anything over the limit is
 * held and merged into a single message as soon as a slot frees up.
 *
 * All sends run through one serialized queue, so chat order equals event order.
 */
export function createReporter(deps: ReporterDeps): Reporter {
  const { config, q, bus, channel } = deps;
  const now = deps.now ?? Date.now;
  const setTimer = deps.setTimer ?? defaultSetTimer;
  const log = deps.log ?? ((line: string) => console.error(line));

  const startedAt = now();
  let stopped = false;
  let tail: Promise<void> = Promise.resolve();
  /** Per chat: send times (unix ms) of unprompted messages in the trailing hour. */
  const sentAt = new Map<string, number[]>();
  /** Per chat: unprompted messages waiting for a slot, oldest first. */
  const held = new Map<string, Outgoing[]>();
  const timers = new Map<string, () => void>();
  /** decision_history rows up to here have been acknowledged (or predate this process). */
  const ackedHistory = new Map<string, number>();
  const historyBaseline = q.listDecisionHistory().reduce((max, h) => Math.max(max, h.id), 0);

  /** Runs `job` after everything queued before it. A failing job never blocks the queue. */
  function enqueue(job: () => Promise<void>): Promise<void> {
    const run = tail.then(async () => {
      if (stopped) return;
      try {
        await job();
      } catch (err) {
        log(`[reporter] ${err instanceof Error ? (err.stack ?? err.message) : String(err)}`);
      }
    });
    tail = run;
    return run;
  }

  function recentSends(chatId: string): number[] {
    let times = sentAt.get(chatId);
    if (!times) {
      // After a restart, rebuild the count from what earlier processes logged. Rows that
      // are replies are answers, which are exempt. An answer sent without a reply id
      // cannot be told apart in the log and is counted; that only errs on the quiet side.
      times = q
        .listOutboundEventsSince(chatId, startedAt - HOUR_MS)
        .filter((e) => e.createdAt < startedAt && e.replyToExternalId === null)
        .map((e) => e.createdAt);
      sentAt.set(chatId, times);
    }
    const cutoff = now() - HOUR_MS;
    while (times.length > 0 && (times[0] as number) <= cutoff) times.shift();
    return times;
  }

  /** Sends one message, records it in `events`, and links announced decisions to it. */
  async function deliver(m: Outgoing): Promise<boolean> {
    let externalId: string;
    try {
      ({ externalId } = await channel.send({
        chatId: m.chatId,
        text: m.text,
        ...(m.replyToExternalId !== undefined ? { replyToExternalId: m.replyToExternalId } : {}),
      }));
    } catch (err) {
      log(`[reporter] send failed (${m.exempt ? 'answer dropped' : 'will retry with the next message'}): ${err instanceof Error ? err.message : String(err)}\n  ${m.text}`);
      return false;
    }
    q.insertEvent({
      channel: channel.name,
      chatId: m.chatId,
      externalId,
      direction: 'out',
      senderId: 'factory',
      senderName: 'factory',
      text: m.text,
      replyToExternalId: m.replyToExternalId ?? null,
      createdAt: now(),
    });
    for (const id of m.decisionIds) q.setDecisionAnnounced(id, externalId);
    return true;
  }

  /** Sends everything held for a chat as one message if the limit allows; else waits. */
  async function releaseHeld(chatId: string): Promise<void> {
    const waiting = held.get(chatId);
    if (!waiting || waiting.length === 0) return;
    const times = recentSends(chatId);
    if (times.length >= config.maxOutboundPerHour) {
      scheduleRelease(chatId, times);
      return;
    }
    held.delete(chatId);
    const merged: Outgoing = {
      chatId,
      text: waiting.map((m) => m.text).join('\n'),
      decisionIds: [...new Set(waiting.flatMap((m) => m.decisionIds))],
      exempt: false,
    };
    if (await deliver(merged)) {
      times.push(now());
    } else {
      // Keep it; it goes out merged with the next message (or is logged on stop).
      held.set(chatId, [...waiting, ...(held.get(chatId) ?? [])]);
    }
  }

  function scheduleRelease(chatId: string, times: number[]): void {
    if (timers.has(chatId) || stopped) return;
    const oldest = times[0];
    if (oldest === undefined) return; // limit is 0: nothing will ever free up
    const cancel = setTimer(
      () => {
        timers.delete(chatId);
        void enqueue(() => releaseHeld(chatId));
      },
      Math.max(1, oldest + HOUR_MS - now() + 1),
    );
    timers.set(chatId, cancel);
  }

  function post(m: Outgoing): Promise<void> {
    return enqueue(async () => {
      if (m.exempt) {
        await deliver(m);
        return;
      }
      // Always go through the held list so delayed messages keep their order.
      const waiting = held.get(m.chatId) ?? [];
      waiting.push(m);
      held.set(m.chatId, waiting);
      await releaseHeld(m.chatId);
    });
  }

  const say = (chatId: string, text: string, decisionIds: string[] = []): Promise<void> =>
    post({ chatId, text, decisionIds, exempt: false });

  // Handlers read the database synchronously, at the moment the event is emitted, and
  // return the send promise so `bus.settled()` also covers the send.

  bus.on('decision_raised', (e) => {
    if (stopped) return;
    const decisions = e.decisionIds
      .map((id) => q.getDecision(id))
      .filter((d) => d !== undefined)
      // Contested decisions are announced by conflict_raised instead.
      .filter((d) => d.status !== 'contested');
    if (decisions.length === 0) return;
    return say(
      e.chatId,
      formatDecisions(decisions),
      decisions.map((d) => d.id),
    );
  });

  bus.on('conflict_raised', (e) => {
    if (stopped) return;
    const d = q.getDecision(e.decisionId);
    if (!d) {
      log(`[reporter] conflict_raised for unknown decision ${e.decisionId}`);
      return;
    }
    return say(e.chatId, formatConflict(d, e.parties), [d.id]);
  });

  bus.on('decision_updated', (e) => {
    if (stopped) return;
    const d = q.getDecision(e.decisionId);
    if (!d) return;
    const since = ackedHistory.get(d.id) ?? historyBaseline;
    const fresh = q.listDecisionHistory(d.id).filter((h) => h.id > since);
    const last = fresh[fresh.length - 1];
    if (!last) return;
    ackedHistory.set(d.id, last.id);
    const text = formatDecisionUpdate(d, fresh);
    if (text) return say(e.chatId, text);
  });

  bus.on('build_finished', (e) => {
    if (stopped) return;
    if (e.status !== 'passed' && e.status !== 'failed') return;
    const build = q.getBuild(e.buildId);
    const text =
      e.status === 'passed'
        ? formatBuildPassed({ ...e, build })
        : formatBuildFailed({ buildId: e.buildId, failures: e.failures, build });
    return say(e.chatId, text);
  });

  bus.on('answer', (e) => {
    if (stopped) return;
    const text = e.text.trim();
    if (!text) return;
    return post({
      chatId: e.chatId,
      text,
      ...(e.replyToExternalId !== undefined ? { replyToExternalId: e.replyToExternalId } : {}),
      decisionIds: [],
      exempt: true,
    });
  });

  return {
    async drain(): Promise<void> {
      // New work may be queued while we wait; loop until the tail stops moving.
      let seen: Promise<void> | undefined;
      while (seen !== tail) {
        seen = tail;
        await seen;
      }
    },

    stop(): void {
      stopped = true;
      for (const cancel of timers.values()) cancel();
      timers.clear();
      const dropped = [...held.values()].reduce((n, list) => n + list.length, 0);
      if (dropped > 0) log(`[reporter] stopped with ${dropped} held message(s) unsent`);
      held.clear();
    },

    heldCount(): number {
      return [...held.values()].reduce((n, list) => n + list.length, 0);
    },
  };
}
