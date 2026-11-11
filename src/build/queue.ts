import type { Queries } from '../db/index.js';
import type { Bus, BuildQueue, BuildStatus } from '../types.js';
import type { LoopOutcome, LoopRun } from './loop.js';
import type { Logger } from './types.js';

export interface QueueDeps {
  q: Queries;
  bus: Bus;
  /** Runs one build to the end. Should not throw; if it does the build is `failed`. */
  runBuild: (run: LoopRun) => Promise<LoopOutcome>;
  /** `PREVIEW_URL`; stored and announced on a pass. */
  previewUrl: string;
  /** Commit subject for builds enqueued without a `spec_changed` summary. */
  commitSubject?: (commit: string) => Promise<string>;
  log?: Logger;
}

interface Job {
  buildId: number;
  commit: string;
  chatId: string;
  summary: string | null;
}

export type FactoryBuildQueue = BuildQueue & {
  /** Like `enqueue`, with the chat and summary the build should report to. */
  enqueue(specCommit: string, meta?: { chatId?: string; summary?: string }): void;
  /** Aborts the running build (it ends `failed`, without an announcement) and refuses new work. */
  stop(): Promise<void>;
};

/**
 * One build at a time (FACTORY.md rule 10).
 *
 * - A commit arriving while a build runs waits in a single slot. A newer commit
 *   replaces the waiting one, whose row goes `queued -> stale` without ever starting
 *   (and without events, since `build_started` was never sent for it).
 * - A running build is stale as soon as a different commit has been enqueued after it.
 *   It is told so (`isStale`), ends `stale` whatever its score, publishes no preview,
 *   and is announced with `build_finished` status `stale`, never `passed`.
 * - Staleness only looks at commits handed to `enqueue`. The product repo's HEAD,
 *   which the build loop itself moves, plays no part.
 */
export function createQueue(deps: QueueDeps): FactoryBuildQueue {
  const { q, bus } = deps;
  const log = deps.log ?? (() => {});
  const abort = new AbortController();

  let newest: string | null = null;
  let pending: Job | null = null;
  let running: Job | null = null;
  let runningDone: Promise<void> = Promise.resolve();
  let lastChatId: string | null = null;
  let stopped = false;
  let idleWaiters: Array<() => void> = [];

  // Rows left over from a process that died mid-build can never finish.
  const now = Date.now();
  for (const b of q.listBuilds({ status: 'running' })) q.updateBuild(b.id, { status: 'failed', finishedAt: now });
  for (const b of q.listBuilds({ status: 'queued' })) q.updateBuild(b.id, { status: 'stale', finishedAt: now });

  const fallbackChatId = (): string => {
    if (lastChatId !== null) return lastChatId;
    // No spec_changed seen yet in this process: use the chat of the most recent message.
    try {
      const events = q.listEvents();
      return events[events.length - 1]?.chatId ?? '';
    } catch {
      return '';
    }
  };

  const settleIdle = () => {
    if (pending || running) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const w of waiters) w();
  };

  const safely = (what: string, fn: () => void) => {
    try {
      fn();
    } catch (err) {
      log(`[queue] ${what} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  async function execute(job: Job): Promise<void> {
    const isStale = () => newest !== job.commit;
    let outcome: LoopOutcome;
    try {
      q.updateBuild(job.buildId, { status: 'running', startedAt: Date.now() });
      bus.emit({ type: 'build_started', buildId: job.buildId, chatId: job.chatId });
      outcome = await deps.runBuild({ buildId: job.buildId, chatId: job.chatId, isStale, signal: abort.signal });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      outcome = { status: 'failed', score: null, failures: [message.slice(0, 200)], rounds: 0 };
    }

    const status: BuildStatus = isStale() ? 'stale' : outcome.status;
    const previewUrl = status === 'passed' ? deps.previewUrl : null;
    safely(`persisting build ${job.buildId}`, () =>
      q.updateBuild(job.buildId, { status, score: outcome.score, previewUrl, finishedAt: Date.now() }),
    );

    if (!stopped) {
      let summary = job.summary ?? '';
      if (!summary && deps.commitSubject) {
        try {
          summary = await deps.commitSubject(job.commit);
        } catch {
          summary = '';
        }
      }
      log(`[build ${job.buildId}] ${status} (score ${outcome.score ?? 'n/a'}, ${outcome.rounds} round(s))`);
      safely(`announcing build ${job.buildId}`, () =>
        bus.emit({
          type: 'build_finished',
          buildId: job.buildId,
          status,
          score: outcome.score,
          previewUrl,
          failures: status === 'passed' ? [] : outcome.failures,
          summary,
          chatId: job.chatId,
        }),
      );
    }
  }

  function pump(): void {
    if (running || !pending || stopped) {
      settleIdle();
      return;
    }
    const job = pending;
    pending = null;
    running = job;
    runningDone = execute(job)
      .catch((err) => log(`[queue] build ${job.buildId} crashed the queue step: ${String(err)}`))
      .finally(() => {
        running = null;
        pump();
      });
  }

  function enqueue(specCommit: string, meta: { chatId?: string; summary?: string } = {}): void {
    if (stopped) return;
    if (meta.chatId !== undefined) lastChatId = meta.chatId;
    const chatId = meta.chatId ?? fallbackChatId();
    const summary = meta.summary?.trim() ? meta.summary.trim() : null;

    newest = specCommit;
    if (pending && pending.commit !== specCommit) {
      // Collapse: the waiting build will never start.
      const dropped = pending;
      pending = null;
      safely(`dropping build ${dropped.buildId}`, () =>
        q.updateBuild(dropped.buildId, { status: 'stale', finishedAt: Date.now() }),
      );
    }
    const same = pending ?? (running?.commit === specCommit ? running : null);
    if (same) {
      // Same commit announced twice: keep the one build, refresh where it reports to.
      if (meta.chatId !== undefined) same.chatId = meta.chatId;
      if (summary) same.summary = summary;
      return;
    }
    const buildId = q.insertBuild({ specCommit, status: 'queued' });
    pending = { buildId, commit: specCommit, chatId, summary };
    pump();
  }

  bus.on('spec_changed', (e) => enqueue(e.commit, { chatId: e.chatId, summary: e.summary }));

  return {
    enqueue,
    idle() {
      if (!pending && !running) return Promise.resolve();
      return new Promise<void>((resolve) => idleWaiters.push(resolve));
    },
    async stop() {
      stopped = true;
      if (pending) {
        const dropped = pending;
        pending = null;
        safely(`dropping build ${dropped.buildId}`, () =>
          q.updateBuild(dropped.buildId, { status: 'stale', finishedAt: Date.now() }),
        );
      }
      abort.abort();
      await runningDone;
      settleIdle();
    },
  };
}
