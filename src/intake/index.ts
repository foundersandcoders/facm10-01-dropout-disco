import type { Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { Bus, Intake, IntakeAction } from '../types.js';
import { applyActions, outcomeToBusEvents, type ApplyOutcome, type SpecChange } from './apply.js';
import { buildContext, classifyBatch, createModelClassifier, readSpec, type Classifier } from './classify.js';
import { Debouncer } from './debounce.js';
import { commitSpec, createModelSpecWriter, oneLineSummary, type SpecWriter } from './specWriter.js';

export type { Classifier, IntakeContext, BatchEvent } from './classify.js';
export type { SpecWriter, SpecWriteInput, SpecWriteOutput } from './specWriter.js';
export type { ApplyOutcome, SpecChange } from './apply.js';
export { ModelOutputError } from './model.js';
export { createModelClassifier } from './classify.js';
export { createModelSpecWriter } from './specWriter.js';

export interface BatchInfo {
  chatId: string;
  eventIds: number[];
  /** The validated actions that were applied. */
  actions: IntakeAction[];
  /** What validation had to repair after the retry (empty when the model was right). */
  problems: string[];
  outcome: ApplyOutcome;
}

export interface IntakeDeps {
  config: Pick<Config, 'anthropicApiKey' | 'intakeModel' | 'debounceMs' | 'debounceMaxMs' | 'productDir'>;
  q: Queries;
  bus: Bus;
  /** Default: the real model with prompts/intake-system.md. */
  classifier?: Classifier;
  /** Default: the real model. Git is always real (`commitSpec`). */
  specWriter?: SpecWriter;
  /** Called after each applied batch, before the spec is written. For logs and tests. */
  onBatch?: (info: BatchInfo) => void;
  /** Default: console.error. Intake never throws out of onEvent/flush. */
  onError?: (err: unknown, where: { chatId: string; stage: 'classify' | 'spec' }) => void;
}

export interface IntakeHandle extends Intake {
  /** Resolves when no batch is being processed (does not fire pending debounce timers). */
  idle(): Promise<void>;
  /** Cancels debounce timers. Unprocessed events stay in the database. */
  stop(): void;
}

/** After this many failures in a row for a chat, stop retrying on a timer and wait for the next event or flush. */
const MAX_AUTO_RETRIES = 3;

export function createIntake(deps: IntakeDeps): IntakeHandle {
  const { config, q, bus } = deps;
  const classifier = deps.classifier ?? createModelClassifier(config);
  const specWriter = deps.specWriter ?? createModelSpecWriter(config);
  const onError =
    deps.onError ??
    ((err, where) => console.error(`[intake] ${where.stage} failed for chat ${where.chatId}:`, err));

  /** All batches run one after another: they share the database and one SPEC.md. */
  let chain: Promise<void> = Promise.resolve();
  let stopped = false;
  const failures = new Map<string, number>();
  /** Applied spec changes whose SPEC.md write has not succeeded yet, per chat. */
  const unwritten = new Map<string, { changes: SpecChange[]; eventIds: number[] }>();

  const debouncer = new Debouncer({
    debounceMs: config.debounceMs,
    maxMs: config.debounceMaxMs,
    onFire: (chatId) => void enqueue(chatId),
  });

  function enqueue(chatId: string): Promise<void> {
    chain = chain.then(() => runBatch(chatId));
    return chain;
  }

  function failed(err: unknown, chatId: string, stage: 'classify' | 'spec'): void {
    try {
      onError(err, { chatId, stage });
    } catch {
      /* an error reporter must not break intake */
    }
    const n = (failures.get(chatId) ?? 0) + 1;
    failures.set(chatId, n);
    if (!stopped && n <= MAX_AUTO_RETRIES) debouncer.push(chatId);
  }

  /** Never rejects. */
  async function runBatch(chatId: string): Promise<void> {
    // Classify and apply. If anything throws before the transaction commits, the
    // events are still unprocessed and are picked up again by the next fire or flush.
    try {
      const events = q.listUnprocessedEvents(chatId);
      if (events.length > 0) {
        const ctx = buildContext(q, config.productDir, chatId, events);
        const checked = await classifyBatch(classifier, ctx);
        const outcome = applyActions(q, events, checked.actions);
        const eventIds = events.map((e) => e.id);
        if (outcome.specChanges.length > 0) {
          const pending = unwritten.get(chatId) ?? { changes: [], eventIds: [] };
          pending.changes.push(...outcome.specChanges);
          pending.eventIds.push(...outcome.specChanges.flatMap((c) => c.eventIds));
          unwritten.set(chatId, pending);
        }
        try {
          deps.onBatch?.({ chatId, eventIds, actions: checked.actions, problems: checked.problems, outcome });
        } catch {
          /* observer only */
        }
        for (const e of outcomeToBusEvents(outcome, chatId)) bus.emit(e);
      }
    } catch (err) {
      failed(err, chatId, 'classify');
      return;
    }

    // Spec. Skipped entirely when no applied action changed product behaviour.
    const pending = unwritten.get(chatId);
    if (pending) {
      try {
        const out = await specWriter({
          currentSpec: readSpec(config.productDir),
          changes: pending.changes,
          decisions: q.listDecisions(),
        });
        const summary = oneLineSummary(out.summary, pending.changes);
        const commit = await commitSpec(config.productDir, out.spec, summary, pending.eventIds);
        unwritten.delete(chatId);
        if (commit) bus.emit({ type: 'spec_changed', commit, summary, chatId });
      } catch (err) {
        failed(err, chatId, 'spec');
        return;
      }
    }
    failures.delete(chatId);
  }

  return {
    onEvent(eventId: number): void {
      if (stopped) return;
      try {
        const event = q.getEvent(eventId);
        if (!event || event.direction !== 'in' || !event.allowed || event.processedAt !== null) return;
        debouncer.push(event.chatId);
      } catch (err) {
        console.error(`[intake] onEvent(${eventId}) failed:`, err);
      }
    },

    async flush(): Promise<void> {
      const chats = new Set<string>([
        ...debouncer.keys(),
        ...unwritten.keys(),
        ...q.listUnprocessedEvents().map((e) => e.chatId),
      ]);
      for (const chatId of chats) {
        debouncer.cancel(chatId);
        void enqueue(chatId);
      }
      await chain;
    },

    async idle(): Promise<void> {
      let seen: Promise<void> | undefined;
      while (seen !== chain) {
        seen = chain;
        await seen;
      }
    },

    stop(): void {
      stopped = true;
      debouncer.stop();
    },
  };
}
