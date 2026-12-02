import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * What the factory is doing right now, for the dashboard. Lives in memory; only the
 * on/off switch is saved, so a restarted factory stays off until someone turns it on.
 */

export type Phase = 'starting' | 'coder' | 'checks' | 'validator' | 'reviewer' | 'fixer' | 'publishing';

export interface Line {
  at: number;
  text: string;
}

export interface Job {
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  url: string;
  startedAt: number;
  phase: Phase;
  round: number;
  phaseStartedAt: number;
  /** Where this job's prompts, reports and agent transcripts are saved. */
  runDir: string | null;
  /** The current agent's latest tool calls and messages, newest last. */
  activity: Line[];
}

export interface QueueItem {
  number: number;
  title: string;
  url: string;
}

export interface Queue {
  ready: QueueItem[];
  waiting: QueueItem[];
  prsToReview: QueueItem[];
  checkedAt: number | null;
}

export interface Finished {
  kind: 'issue' | 'pr';
  number: number;
  title: string;
  outcome: string;
  url: string | null;
  at: number;
  durationMs: number;
}

export interface Snapshot {
  repo: string;
  on: boolean;
  /** Problems that stop the factory being turned on, such as missing agent credentials. */
  blockers: string[];
  /** Things to know that do not stop it, such as running without the sandbox. */
  warnings: string[];
  /** When set, the factory only touches these issues (and their PRs). */
  onlyIssues: number[] | null;
  startedAt: number;
  job: Job | null;
  queue: Queue;
  finished: Finished[];
  events: Line[];
}

const MAX_ACTIVITY = 60;
const MAX_EVENTS = 150;
const MAX_FINISHED = 40;

export class FactoryStatus {
  private on: boolean;
  private job: Job | null = null;
  private queue: Queue = { ready: [], waiting: [], prsToReview: [], checkedAt: null };
  private finished: Finished[] = [];
  private events: Line[] = [];
  private readonly startedAt: number;
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly o: { repo: string; stateFile: string; onlyIssues: number[] | null; blockers?: string[]; warnings?: string[]; now?: () => number },
  ) {
    this.startedAt = this.now();
    this.on = false;
    try {
      if (existsSync(o.stateFile)) this.on = JSON.parse(readFileSync(o.stateFile, 'utf8')).on === true;
    } catch {
      /* a broken state file means off */
    }
  }

  private now() {
    return this.o.now ? this.o.now() : Date.now();
  }

  isOn(): boolean {
    return this.on && this.blockers().length === 0;
  }

  blockers(): string[] {
    return this.o.blockers ?? [];
  }

  /** Called when the switch changes, so the main loop can wake up at once. */
  onSwitch(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** Returns false (and changes nothing) when turning on is blocked. */
  setOn(on: boolean): boolean {
    if (on && this.blockers().length > 0) return false;
    this.on = on;
    for (const fn of this.listeners) fn();
    mkdirSync(dirname(this.o.stateFile), { recursive: true });
    writeFileSync(this.o.stateFile, JSON.stringify({ on }) + '\n');
    this.event(on ? 'Turned on' : 'Turned off: the current job finishes, then nothing new starts');
    return true;
  }

  onlyIssues(): number[] | null {
    return this.o.onlyIssues;
  }

  event(text: string): void {
    this.events.push({ at: this.now(), text });
    if (this.events.length > MAX_EVENTS) this.events.splice(0, this.events.length - MAX_EVENTS);
  }

  setQueue(q: Omit<Queue, 'checkedAt'>): void {
    this.queue = { ...q, checkedAt: this.now() };
  }

  startJob(j: Pick<Job, 'kind' | 'number' | 'title' | 'url'>): void {
    const at = this.now();
    this.job = { ...j, startedAt: at, phase: 'starting', round: 0, phaseStartedAt: at, runDir: null, activity: [] };
  }

  setRunDir(dir: string): void {
    if (this.job) this.job.runDir = dir;
  }

  phase(phase: Phase, round: number): void {
    if (!this.job) return;
    this.job.phase = phase;
    this.job.round = round;
    this.job.phaseStartedAt = this.now();
    this.job.activity = [];
  }

  /** One line of agent activity, and its raw event saved to the job's transcript. */
  activity(text: string, raw?: string): void {
    if (!this.job) return;
    if (text) {
      this.job.activity.push({ at: this.now(), text });
      if (this.job.activity.length > MAX_ACTIVITY) this.job.activity.splice(0, this.job.activity.length - MAX_ACTIVITY);
    }
    if (raw && this.job.runDir) {
      try {
        appendFileSync(join(this.job.runDir, `transcript-${this.job.phase}-round-${this.job.round}.jsonl`), raw + '\n');
      } catch {
        /* the transcript is a nice-to-have */
      }
    }
  }

  endJob(outcome: string, url: string | null = null): void {
    if (!this.job) return;
    const j = this.job;
    this.finished.unshift({ kind: j.kind, number: j.number, title: j.title, outcome, url, at: this.now(), durationMs: this.now() - j.startedAt });
    if (this.finished.length > MAX_FINISHED) this.finished.length = MAX_FINISHED;
    this.job = null;
  }

  snapshot(): Snapshot {
    return {
      repo: this.o.repo,
      on: this.isOn(),
      blockers: this.blockers(),
      warnings: this.o.warnings ?? [],
      onlyIssues: this.o.onlyIssues,
      startedAt: this.startedAt,
      job: this.job ? { ...this.job, activity: [...this.job.activity] } : null,
      queue: this.queue,
      finished: [...this.finished],
      events: [...this.events],
    };
  }
}

/** One line for the dashboard from one Claude Code stream-json event, or '' to skip it. */
export function describeAgentEvent(raw: string): string {
  let e: Record<string, unknown>;
  try {
    e = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return '';
  }
  if (e['type'] === 'system' && e['subtype'] === 'init') return 'Agent started';
  if (e['type'] === 'result') return e['is_error'] ? `Agent failed: ${String(e['result'] ?? '').slice(0, 160)}` : 'Agent finished';
  if (e['type'] !== 'assistant') return '';
  const content = ((e['message'] as { content?: unknown[] } | undefined)?.content ?? []) as Record<string, unknown>[];
  const parts: string[] = [];
  for (const c of content) {
    if (c['type'] === 'text' && typeof c['text'] === 'string' && c['text'].trim()) {
      parts.push(`“${c['text'].trim().replace(/\s+/g, ' ').slice(0, 160)}”`);
    } else if (c['type'] === 'tool_use') {
      parts.push(describeTool(String(c['name'] ?? 'tool'), (c['input'] ?? {}) as Record<string, unknown>));
    }
  }
  return parts.join('  ·  ');
}

function describeTool(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const short = (t: string, n = 110) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  switch (name) {
    case 'Read':
      return `Read ${s('file_path')}`;
    case 'Edit':
      return `Edit ${s('file_path')}`;
    case 'Write':
      return `Write ${s('file_path')}`;
    case 'Glob':
      return `Find files ${s('pattern')}`;
    case 'Grep':
      return `Search “${short(s('pattern'), 60)}”`;
    case 'Bash':
      return `$ ${short(s('command').replace(/\s+/g, ' '))}`;
    case 'StructuredOutput':
      return 'Writing its report';
  }
  if (name.startsWith('mcp__playwright__')) {
    const action = name.slice('mcp__playwright__browser_'.length) || name;
    const detail = s('url') || s('element') || s('text') || '';
    return `Browser: ${action.replace(/_/g, ' ')}${detail ? ` ${short(detail, 80)}` : ''}`;
  }
  return name;
}
