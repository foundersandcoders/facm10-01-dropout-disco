import type { BuildStatus, ValidatorReport } from '../types.js';
import type { Db } from './client.js';

// ---------- Row types (camelCase views of schema.sql) ----------

export interface EventRow {
  id: number;
  channel: string;
  chatId: string;
  externalId: string | null;
  direction: 'in' | 'out';
  senderId: string;
  senderName: string;
  text: string;
  replyToExternalId: string | null;
  allowed: boolean;
  createdAt: number;
  processedAt: number | null;
}

export type DecisionStatus = 'assumed' | 'confirmed' | 'contested';
export type DecisionSource = 'intake' | 'coder' | 'conflict';

export interface DecisionRow {
  id: string;
  question: string;
  options: string[];
  chosen: string;
  status: DecisionStatus;
  source: DecisionSource;
  decidedBy: string | null;
  announcedExternalId: string | null;
  createdAt: number;
  updatedAt: number;
}

export type DecisionHistoryAction = 'raised' | 'confirmed' | 'corrected' | 'concern' | 'contested';

export interface DecisionHistoryRow {
  id: number;
  decisionId: string;
  eventId: number | null;
  action: DecisionHistoryAction;
  value: string | null;
  actor: string;
  createdAt: number;
}

export type BacklogStatus = 'open' | 'planned' | 'done' | 'dropped';

export interface BacklogRow {
  id: number;
  text: string;
  sourceEventId: number | null;
  status: BacklogStatus;
  createdAt: number;
}

export interface ScenarioRow {
  id: number;
  title: string;
  steps: string[];
  expected: string;
  sourceEventId: number | null;
  active: boolean;
  createdAt: number;
}

export interface BuildRow {
  id: number;
  specCommit: string;
  status: BuildStatus;
  round: number;
  score: number | null;
  report: ValidatorReport | null;
  previewUrl: string | null;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
}

// ---------- Inputs ----------

export interface NewEvent {
  channel: string;
  chatId: string;
  externalId?: string | null;
  direction: 'in' | 'out';
  senderId: string;
  senderName: string;
  text: string;
  replyToExternalId?: string | null;
  allowed?: boolean;
  createdAt?: number;
}

export interface NewDecision {
  /** Omit to take the next free `D<n>`. */
  id?: string;
  question: string;
  options: string[];
  chosen: string;
  status: DecisionStatus;
  source: DecisionSource;
  decidedBy?: string | null;
  createdAt?: number;
}

export interface DecisionPatch {
  question?: string;
  options?: string[];
  chosen?: string;
  status?: DecisionStatus;
  decidedBy?: string | null;
  announcedExternalId?: string | null;
  updatedAt?: number;
}

export interface NewDecisionHistory {
  decisionId: string;
  eventId?: number | null;
  action: DecisionHistoryAction;
  value?: string | null;
  actor: string;
  createdAt?: number;
}

export interface NewScenario {
  title: string;
  steps: string[];
  expected: string;
  sourceEventId?: number | null;
  active?: boolean;
  createdAt?: number;
}

export interface BuildPatch {
  status?: BuildStatus;
  round?: number;
  score?: number | null;
  report?: ValidatorReport | null;
  previewUrl?: string | null;
  startedAt?: number | null;
  finishedAt?: number | null;
}

// ---------- Mapping ----------

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = Record<string, any>;

const toEvent = (r: Raw): EventRow => ({
  id: r.id,
  channel: r.channel,
  chatId: r.chat_id,
  externalId: r.external_id,
  direction: r.direction,
  senderId: r.sender_id,
  senderName: r.sender_name,
  text: r.text,
  replyToExternalId: r.reply_to_external_id,
  allowed: r.allowed === 1,
  createdAt: r.created_at,
  processedAt: r.processed_at,
});

const toDecision = (r: Raw): DecisionRow => ({
  id: r.id,
  question: r.question,
  options: JSON.parse(r.options) as string[],
  chosen: r.chosen,
  status: r.status,
  source: r.source,
  decidedBy: r.decided_by,
  announcedExternalId: r.announced_external_id,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});

const toHistory = (r: Raw): DecisionHistoryRow => ({
  id: r.id,
  decisionId: r.decision_id,
  eventId: r.event_id,
  action: r.action,
  value: r.value,
  actor: r.actor,
  createdAt: r.created_at,
});

const toBacklog = (r: Raw): BacklogRow => ({
  id: r.id,
  text: r.text,
  sourceEventId: r.source_event_id,
  status: r.status,
  createdAt: r.created_at,
});

const toScenario = (r: Raw): ScenarioRow => ({
  id: r.id,
  title: r.title,
  steps: JSON.parse(r.steps) as string[],
  expected: r.expected,
  sourceEventId: r.source_event_id,
  active: r.active === 1,
  createdAt: r.created_at,
});

const toBuild = (r: Raw): BuildRow => ({
  id: r.id,
  specCommit: r.spec_commit,
  status: r.status,
  round: r.round,
  score: r.score,
  report: r.report ? (JSON.parse(r.report) as ValidatorReport) : null,
  previewUrl: r.preview_url,
  createdAt: r.created_at,
  startedAt: r.started_at,
  finishedAt: r.finished_at,
});

function placeholders(n: number): string {
  return Array.from({ length: n }, () => '?').join(',');
}

// ---------- Queries ----------

export function createQueries(db: Db) {
  const q = {
    /** Runs `fn` in one SQLite transaction (synchronous; nested calls become savepoints). */
    transaction<T>(fn: () => T): T {
      return db.transaction(fn)();
    },

    // ----- events -----
    insertEvent(e: NewEvent): number {
      const info = db
        .prepare(
          `INSERT INTO events (channel, chat_id, external_id, direction, sender_id, sender_name,
             text, reply_to_external_id, allowed, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          e.channel,
          e.chatId,
          e.externalId ?? null,
          e.direction,
          e.senderId,
          e.senderName,
          e.text,
          e.replyToExternalId ?? null,
          e.allowed === false ? 0 : 1,
          e.createdAt ?? Date.now(),
        );
      return Number(info.lastInsertRowid);
    },

    getEvent(id: number): EventRow | undefined {
      const r = db.prepare('SELECT * FROM events WHERE id = ?').get(id) as Raw | undefined;
      return r && toEvent(r);
    },

    /** Returns the events with these ids, ordered by id. Unknown ids are skipped. */
    getEvents(ids: number[]): EventRow[] {
      if (ids.length === 0) return [];
      const rows = db
        .prepare(`SELECT * FROM events WHERE id IN (${placeholders(ids.length)}) ORDER BY id`)
        .all(...ids) as Raw[];
      return rows.map(toEvent);
    },

    getEventByExternalId(chatId: string, externalId: string): EventRow | undefined {
      const r = db
        .prepare('SELECT * FROM events WHERE chat_id = ? AND external_id = ? ORDER BY id DESC LIMIT 1')
        .get(chatId, externalId) as Raw | undefined;
      return r && toEvent(r);
    },

    setEventExternalId(id: number, externalId: string): void {
      db.prepare('UPDATE events SET external_id = ? WHERE id = ?').run(externalId, id);
    },

    /** Allowed inbound events intake has not handled yet, oldest first. */
    listUnprocessedEvents(chatId?: string): EventRow[] {
      const rows = (
        chatId === undefined
          ? db
              .prepare(
                `SELECT * FROM events WHERE direction = 'in' AND allowed = 1
                 AND processed_at IS NULL ORDER BY id`,
              )
              .all()
          : db
              .prepare(
                `SELECT * FROM events WHERE direction = 'in' AND allowed = 1
                 AND processed_at IS NULL AND chat_id = ? ORDER BY id`,
              )
              .all(chatId)
      ) as Raw[];
      return rows.map(toEvent);
    },

    /** The last `limit` events of a chat (both directions), returned oldest first. */
    listRecentEvents(chatId: string, limit = 30): EventRow[] {
      const rows = db
        .prepare('SELECT * FROM events WHERE chat_id = ? ORDER BY id DESC LIMIT ?')
        .all(chatId, limit) as Raw[];
      return rows.map(toEvent).reverse();
    },

    /** Outbound events of a chat created at or after `since` (unix ms), oldest first. */
    listOutboundEventsSince(chatId: string, since: number): EventRow[] {
      const rows = db
        .prepare(
          `SELECT * FROM events WHERE direction = 'out' AND chat_id = ? AND created_at >= ? ORDER BY id`,
        )
        .all(chatId, since) as Raw[];
      return rows.map(toEvent);
    },

    listEvents(filter: { chatId?: string; direction?: 'in' | 'out' } = {}): EventRow[] {
      const where: string[] = [];
      const args: unknown[] = [];
      if (filter.chatId !== undefined) {
        where.push('chat_id = ?');
        args.push(filter.chatId);
      }
      if (filter.direction !== undefined) {
        where.push('direction = ?');
        args.push(filter.direction);
      }
      const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY id`;
      return (db.prepare(sql).all(...args) as Raw[]).map(toEvent);
    },

    markEventsProcessed(ids: number[], at: number = Date.now()): void {
      if (ids.length === 0) return;
      db.prepare(`UPDATE events SET processed_at = ? WHERE id IN (${placeholders(ids.length)})`).run(
        at,
        ...ids,
      );
    },

    // ----- decisions -----
    /** Next free id of the form `D<n>` (max existing n + 1). */
    nextDecisionId(): string {
      const rows = db.prepare('SELECT id FROM decisions').all() as { id: string }[];
      let max = 0;
      for (const { id } of rows) {
        const m = /^D(\d+)$/.exec(id);
        if (m) max = Math.max(max, Number(m[1]));
      }
      return `D${max + 1}`;
    },

    /** Inserts a decision and returns its id. Does not write history. */
    insertDecision(d: NewDecision): string {
      const id = d.id ?? q.nextDecisionId();
      const now = d.createdAt ?? Date.now();
      db.prepare(
        `INSERT INTO decisions (id, question, options, chosen, status, source, decided_by,
           created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, d.question, JSON.stringify(d.options), d.chosen, d.status, d.source, d.decidedBy ?? null, now, now);
      return id;
    },

    getDecision(id: string): DecisionRow | undefined {
      const r = db.prepare('SELECT * FROM decisions WHERE id = ?').get(id) as Raw | undefined;
      return r && toDecision(r);
    },

    getDecisionByAnnouncedExternalId(externalId: string): DecisionRow | undefined {
      const r = db
        .prepare('SELECT * FROM decisions WHERE announced_external_id = ? ORDER BY created_at LIMIT 1')
        .get(externalId) as Raw | undefined;
      return r && toDecision(r);
    },

    /** All decisions announced in the given channel message (several can share one message). */
    listDecisionsByAnnouncedExternalId(externalId: string): DecisionRow[] {
      const rows = db
        .prepare('SELECT * FROM decisions WHERE announced_external_id = ?')
        .all(externalId) as Raw[];
      return rows.map(toDecision).sort(byDecisionNumber);
    },

    /** All decisions in numeric id order (D1, D2, ... D10). */
    listDecisions(filter: { status?: DecisionStatus } = {}): DecisionRow[] {
      const rows = (
        filter.status === undefined
          ? db.prepare('SELECT * FROM decisions').all()
          : db.prepare('SELECT * FROM decisions WHERE status = ?').all(filter.status)
      ) as Raw[];
      return rows.map(toDecision).sort(byDecisionNumber);
    },

    /** Updates the given fields and bumps updated_at. Does not write history. */
    updateDecision(id: string, patch: DecisionPatch): void {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.question !== undefined) (sets.push('question = ?'), args.push(patch.question));
      if (patch.options !== undefined) (sets.push('options = ?'), args.push(JSON.stringify(patch.options)));
      if (patch.chosen !== undefined) (sets.push('chosen = ?'), args.push(patch.chosen));
      if (patch.status !== undefined) (sets.push('status = ?'), args.push(patch.status));
      if (patch.decidedBy !== undefined) (sets.push('decided_by = ?'), args.push(patch.decidedBy));
      if (patch.announcedExternalId !== undefined)
        (sets.push('announced_external_id = ?'), args.push(patch.announcedExternalId));
      sets.push('updated_at = ?');
      args.push(patch.updatedAt ?? Date.now());
      db.prepare(`UPDATE decisions SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    },

    setDecisionAnnounced(id: string, externalId: string): void {
      db.prepare('UPDATE decisions SET announced_external_id = ? WHERE id = ?').run(externalId, id);
    },

    /** Changes a decision's id, carrying its history along. Fails if `newId` exists. */
    renameDecision(oldId: string, newId: string): void {
      if (oldId === newId) return;
      q.transaction(() => {
        db.prepare(
          `INSERT INTO decisions (id, question, options, chosen, status, source, decided_by,
             announced_external_id, created_at, updated_at)
           SELECT ?, question, options, chosen, status, source, decided_by,
             announced_external_id, created_at, updated_at FROM decisions WHERE id = ?`,
        ).run(newId, oldId);
        db.prepare('UPDATE decision_history SET decision_id = ? WHERE decision_id = ?').run(newId, oldId);
        db.prepare('DELETE FROM decisions WHERE id = ?').run(oldId);
      });
    },

    // ----- decision_history -----
    insertDecisionHistory(h: NewDecisionHistory): number {
      const info = db
        .prepare(
          `INSERT INTO decision_history (decision_id, event_id, action, value, actor, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(h.decisionId, h.eventId ?? null, h.action, h.value ?? null, h.actor, h.createdAt ?? Date.now());
      return Number(info.lastInsertRowid);
    },

    /** History in insertion order; all decisions if no id is given. */
    listDecisionHistory(decisionId?: string): DecisionHistoryRow[] {
      const rows = (
        decisionId === undefined
          ? db.prepare('SELECT * FROM decision_history ORDER BY id').all()
          : db.prepare('SELECT * FROM decision_history WHERE decision_id = ? ORDER BY id').all(decisionId)
      ) as Raw[];
      return rows.map(toHistory);
    },

    // ----- backlog -----
    insertBacklog(b: { text: string; sourceEventId?: number | null; createdAt?: number }): number {
      const info = db
        .prepare('INSERT INTO backlog (text, source_event_id, created_at) VALUES (?, ?, ?)')
        .run(b.text, b.sourceEventId ?? null, b.createdAt ?? Date.now());
      return Number(info.lastInsertRowid);
    },

    listBacklog(filter: { status?: BacklogStatus } = {}): BacklogRow[] {
      const rows = (
        filter.status === undefined
          ? db.prepare('SELECT * FROM backlog ORDER BY id').all()
          : db.prepare('SELECT * FROM backlog WHERE status = ? ORDER BY id').all(filter.status)
      ) as Raw[];
      return rows.map(toBacklog);
    },

    updateBacklogStatus(id: number, status: BacklogStatus): void {
      db.prepare('UPDATE backlog SET status = ? WHERE id = ?').run(status, id);
    },

    // ----- scenarios -----
    insertScenario(s: NewScenario): number {
      const info = db
        .prepare(
          `INSERT INTO scenarios (title, steps, expected, source_event_id, active, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          s.title,
          JSON.stringify(s.steps),
          s.expected,
          s.sourceEventId ?? null,
          s.active === false ? 0 : 1,
          s.createdAt ?? Date.now(),
        );
      return Number(info.lastInsertRowid);
    },

    getScenario(id: number): ScenarioRow | undefined {
      const r = db.prepare('SELECT * FROM scenarios WHERE id = ?').get(id) as Raw | undefined;
      return r && toScenario(r);
    },

    listScenarios(filter: { activeOnly?: boolean } = {}): ScenarioRow[] {
      const rows = (
        filter.activeOnly
          ? db.prepare('SELECT * FROM scenarios WHERE active = 1 ORDER BY id').all()
          : db.prepare('SELECT * FROM scenarios ORDER BY id').all()
      ) as Raw[];
      return rows.map(toScenario);
    },

    setScenarioActive(id: number, active: boolean): void {
      db.prepare('UPDATE scenarios SET active = ? WHERE id = ?').run(active ? 1 : 0, id);
    },

    // ----- builds -----
    insertBuild(b: { specCommit: string; status?: BuildStatus; createdAt?: number }): number {
      const info = db
        .prepare('INSERT INTO builds (spec_commit, status, created_at) VALUES (?, ?, ?)')
        .run(b.specCommit, b.status ?? 'queued', b.createdAt ?? Date.now());
      return Number(info.lastInsertRowid);
    },

    getBuild(id: number): BuildRow | undefined {
      const r = db.prepare('SELECT * FROM builds WHERE id = ?').get(id) as Raw | undefined;
      return r && toBuild(r);
    },

    updateBuild(id: number, patch: BuildPatch): void {
      const sets: string[] = [];
      const args: unknown[] = [];
      if (patch.status !== undefined) (sets.push('status = ?'), args.push(patch.status));
      if (patch.round !== undefined) (sets.push('round = ?'), args.push(patch.round));
      if (patch.score !== undefined) (sets.push('score = ?'), args.push(patch.score));
      if (patch.report !== undefined)
        (sets.push('report = ?'), args.push(patch.report === null ? null : JSON.stringify(patch.report)));
      if (patch.previewUrl !== undefined) (sets.push('preview_url = ?'), args.push(patch.previewUrl));
      if (patch.startedAt !== undefined) (sets.push('started_at = ?'), args.push(patch.startedAt));
      if (patch.finishedAt !== undefined) (sets.push('finished_at = ?'), args.push(patch.finishedAt));
      if (sets.length === 0) return;
      db.prepare(`UPDATE builds SET ${sets.join(', ')} WHERE id = ?`).run(...args, id);
    },

    listBuilds(filter: { status?: BuildStatus } = {}): BuildRow[] {
      const rows = (
        filter.status === undefined
          ? db.prepare('SELECT * FROM builds ORDER BY id').all()
          : db.prepare('SELECT * FROM builds WHERE status = ? ORDER BY id').all(filter.status)
      ) as Raw[];
      return rows.map(toBuild);
    },

    /** Most recently created build, optionally restricted to a status. */
    latestBuild(filter: { status?: BuildStatus } = {}): BuildRow | undefined {
      const r = (
        filter.status === undefined
          ? db.prepare('SELECT * FROM builds ORDER BY id DESC LIMIT 1').get()
          : db.prepare('SELECT * FROM builds WHERE status = ? ORDER BY id DESC LIMIT 1').get(filter.status)
      ) as Raw | undefined;
      return r && toBuild(r);
    },
  };
  return q;
}

export type Queries = ReturnType<typeof createQueries>;

function decisionNumber(id: string): number {
  const m = /^D(\d+)$/.exec(id);
  return m ? Number(m[1]) : Number.MAX_SAFE_INTEGER;
}

function byDecisionNumber(a: DecisionRow, b: DecisionRow): number {
  return decisionNumber(a.id) - decisionNumber(b.id) || a.id.localeCompare(b.id);
}
