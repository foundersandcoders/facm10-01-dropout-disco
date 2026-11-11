// CONTRACT FILE. Do not edit without orchestrator sign-off.

// ---------- Channels ----------
export interface InboundMessage {
  externalId: string;
  chatId: string;
  senderId: string;
  senderName: string;
  text: string;
  replyToExternalId?: string;
  timestamp: number; // unix ms
}

export interface OutboundMessage {
  chatId: string;
  text: string;
  replyToExternalId?: string;
}

export interface Channel {
  readonly name: string;
  start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void>;
  send(m: OutboundMessage): Promise<{ externalId: string }>;
  stop(): Promise<void>;
}

// ---------- Intake ----------
export type IntakeAction =
  | { type: 'new_request'; eventIds: number[]; requirement: string }
  | { type: 'raise_decision'; eventIds: number[]; question: string; options: string[]; default: string }
  | { type: 'confirm_decision'; eventIds: number[]; decisionId: string; choice: string }
  | { type: 'correct_decision'; eventIds: number[]; decisionId: string; choice: string; reason?: string }
  | { type: 'concern'; eventIds: number[]; decisionId: string | null; text: string }
  | { type: 'conflict'; eventIds: number[]; question: string; options: string[]; parties: string[] }
  | { type: 'backlog'; eventIds: number[]; text: string }
  | { type: 'scenario'; eventIds: number[]; title: string; steps: string[]; expected: string; specNote?: string }
  | { type: 'question'; eventIds: number[]; answer: string }
  | { type: 'ignore'; eventIds: number[] };

// raise_decision may reuse the eventIds of the new_request that prompted it;
// it is the one action type exempt from the "each event in exactly one action" rule.

export interface IntakeResult {
  actions: IntakeAction[];
}

export interface Intake {
  /** Called for every allowed inbound event after it is stored. Handles debounce itself. */
  onEvent(eventId: number): void;
  /** Process everything pending now. Used by tests and on shutdown. */
  flush(): Promise<void>;
}

// ---------- Build ----------
export type BuildStatus = 'queued' | 'running' | 'passed' | 'failed' | 'stale';

export interface ScenarioResult {
  scenarioId: number;
  pass: boolean;
  observed: string; // plain description of what happened; safe to show the coder
}

export interface ValidatorReport {
  results: ScenarioResult[];
  score: number; // passed / total, 1 if there are no scenarios and the smoke check passes
  smokeOk: boolean; // builds, loads, no console errors
}

export interface BuildQueue {
  enqueue(specCommit: string): void;
  idle(): Promise<void>; // resolves when nothing is queued or running
}

// ---------- Event bus ----------
export type FactoryEvent =
  | { type: 'spec_changed'; commit: string; summary: string; chatId: string }
  | { type: 'decision_raised'; decisionIds: string[]; chatId: string }
  | { type: 'decision_updated'; decisionId: string; chatId: string }
  | { type: 'conflict_raised'; decisionId: string; parties: string[]; chatId: string }
  | { type: 'answer'; text: string; replyToExternalId?: string; chatId: string }
  | { type: 'build_started'; buildId: number; chatId: string }
  | { type: 'build_finished'; buildId: number; status: BuildStatus; score: number | null;
      previewUrl: string | null; failures: string[]; summary: string; chatId: string };

export interface Bus {
  emit(e: FactoryEvent): void;
  on<T extends FactoryEvent['type']>(
    type: T,
    handler: (e: Extract<FactoryEvent, { type: T }>) => void | Promise<void>,
  ): void;
}
