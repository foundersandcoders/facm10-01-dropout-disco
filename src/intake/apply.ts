import type { EventRow, Queries } from '../db/index.js';
import type { FactoryEvent, IntakeAction } from '../types.js';

/** A change to product behaviour that the spec writer must fold into SPEC.md. */
export type SpecChange =
  | { kind: 'requirement'; text: string; eventIds: number[] }
  | {
      kind: 'decision';
      change: 'raised' | 'confirmed' | 'corrected';
      decisionId: string;
      question: string;
      choice: string;
      reason?: string;
      eventIds: number[];
    }
  | { kind: 'rule'; text: string; eventIds: number[] };

export interface ApplyOutcome {
  /** Ids of decisions raised by `raise_decision`, in order. */
  raised: string[];
  /** Ids of decisions confirmed or corrected (deduplicated, in order). */
  updated: string[];
  conflicts: { decisionId: string; parties: string[] }[];
  answers: { text: string; replyToExternalId?: string }[];
  /** Empty when nothing in the batch changes product behaviour. */
  specChanges: SpecChange[];
  /** Actions that could not be applied (e.g. unknown decision id). */
  skipped: string[];
}

export const FACTORY_ACTOR = 'factory';
export const CONFLICT_CHOSEN = 'unchanged';
export const CONCERN_PREFIX = 'Concern: ';

/**
 * Applies the actions in order and marks the batch's events processed, all in one
 * transaction. Emits nothing; see `outcomeToBusEvents`.
 */
export function applyActions(
  q: Queries,
  events: EventRow[],
  actions: IntakeAction[],
  now: number = Date.now(),
): ApplyOutcome {
  const byId = new Map(events.map((e) => [e.id, e]));
  const out: ApplyOutcome = { raised: [], updated: [], conflicts: [], answers: [], specChanges: [], skipped: [] };

  q.transaction(() => {
    for (const a of actions) {
      const own = a.eventIds.map((id) => byId.get(id)).filter((e): e is EventRow => e !== undefined);
      const first = own[0];
      const last = own[own.length - 1];
      const firstId = first?.id ?? null;

      switch (a.type) {
        case 'new_request':
          out.specChanges.push({ kind: 'requirement', text: a.requirement, eventIds: a.eventIds });
          break;

        case 'raise_decision': {
          const id = q.insertDecision({
            question: a.question,
            options: a.options,
            chosen: a.default,
            status: 'assumed',
            source: 'intake',
            createdAt: now,
          });
          q.insertDecisionHistory({
            decisionId: id,
            eventId: firstId,
            action: 'raised',
            value: a.default,
            actor: FACTORY_ACTOR,
            createdAt: now,
          });
          out.raised.push(id);
          out.specChanges.push({
            kind: 'decision',
            change: 'raised',
            decisionId: id,
            question: a.question,
            choice: a.default,
            eventIds: a.eventIds,
          });
          break;
        }

        case 'confirm_decision':
        case 'correct_decision': {
          const decision = q.getDecision(a.decisionId);
          if (!decision) {
            out.skipped.push(`${a.type}: unknown decision ${a.decisionId}`);
            break;
          }
          const actor = last?.senderName ?? FACTORY_ACTOR;
          const change = a.type === 'confirm_decision' ? 'confirmed' : 'corrected';
          q.updateDecision(a.decisionId, {
            chosen: a.choice,
            status: 'confirmed',
            decidedBy: actor,
            updatedAt: now,
          });
          q.insertDecisionHistory({
            decisionId: a.decisionId,
            eventId: last?.id ?? null,
            action: change,
            value: a.choice,
            actor,
            createdAt: now,
          });
          if (!out.updated.includes(a.decisionId)) out.updated.push(a.decisionId);
          out.specChanges.push({
            kind: 'decision',
            change,
            decisionId: a.decisionId,
            question: decision.question,
            choice: a.choice,
            ...(a.type === 'correct_decision' && a.reason ? { reason: a.reason } : {}),
            eventIds: a.eventIds,
          });
          break;
        }

        case 'concern': {
          const decision = a.decisionId === null ? undefined : q.getDecision(a.decisionId);
          if (decision) {
            q.insertDecisionHistory({
              decisionId: decision.id,
              eventId: firstId,
              action: 'concern',
              value: a.text,
              actor: first?.senderName ?? FACTORY_ACTOR,
              createdAt: now,
            });
          } else {
            q.insertBacklog({ text: CONCERN_PREFIX + a.text, sourceEventId: firstId, createdAt: now });
          }
          break;
        }

        case 'conflict': {
          const id = q.insertDecision({
            question: a.question,
            options: a.options,
            chosen: CONFLICT_CHOSEN,
            status: 'contested',
            source: 'conflict',
            createdAt: now,
          });
          q.insertDecisionHistory({
            decisionId: id,
            eventId: firstId,
            action: 'contested',
            value: a.options.join(' vs '),
            actor: a.parties.join(', ') || FACTORY_ACTOR,
            createdAt: now,
          });
          out.conflicts.push({ decisionId: id, parties: a.parties });
          break;
        }

        case 'backlog':
          q.insertBacklog({ text: a.text, sourceEventId: firstId, createdAt: now });
          break;

        case 'scenario':
          q.insertScenario({
            title: a.title,
            steps: a.steps,
            expected: a.expected,
            sourceEventId: firstId,
            createdAt: now,
          });
          if (a.specNote) out.specChanges.push({ kind: 'rule', text: a.specNote, eventIds: a.eventIds });
          break;

        case 'question':
          out.answers.push({
            text: a.answer,
            ...(last?.externalId ? { replyToExternalId: last.externalId } : {}),
          });
          break;

        case 'ignore':
          break;
      }
    }
    q.markEventsProcessed(
      events.map((e) => e.id),
      now,
    );
  });

  return out;
}

/** Bus events for an applied batch (everything except `spec_changed`). */
export function outcomeToBusEvents(outcome: ApplyOutcome, chatId: string): FactoryEvent[] {
  const events: FactoryEvent[] = [];
  if (outcome.raised.length > 0) {
    events.push({ type: 'decision_raised', decisionIds: outcome.raised, chatId });
  }
  for (const decisionId of outcome.updated) events.push({ type: 'decision_updated', decisionId, chatId });
  for (const c of outcome.conflicts) {
    events.push({ type: 'conflict_raised', decisionId: c.decisionId, parties: c.parties, chatId });
  }
  for (const a of outcome.answers) {
    events.push({
      type: 'answer',
      text: a.text,
      ...(a.replyToExternalId ? { replyToExternalId: a.replyToExternalId } : {}),
      chatId,
    });
  }
  return events;
}
