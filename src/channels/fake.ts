import { readFileSync } from 'node:fs';
import type { Queries } from '../db/index.js';
import type { BuildQueue, Channel, InboundMessage, Intake, OutboundMessage } from '../types.js';

export const FAKE_CHAT_ID = 'fake';

/** One parsed transcript line. `t` is seconds from the start of the replay. */
export type TranscriptLine =
  | { t: number; flush: true }
  | { t: number; senderId: string; senderName: string; text: string; replyTo?: string };

export interface Drainable {
  drain(): Promise<void>;
}

export interface FakeChannelDeps {
  /** Absolute path of the JSONL transcript. Ignored when `lines` is given. */
  transcriptPath?: string;
  /** Pre-parsed transcript, for tests. */
  lines?: TranscriptLine[];
  /** Time multiplier: 100 means 1s of transcript takes 10ms. */
  speed: number;
  q: Queries;
  intake: Pick<Intake, 'flush'>;
  buildQueue: Pick<BuildQueue, 'idle'>;
  bus: { settled(): Promise<void> };
  /** May also be attached later with `attachReporter` (the reporter needs the channel first). */
  reporter?: Drainable;
  /** Where the conversation is printed. Default: stdout. */
  write?: (line: string) => void;
  /** Where warnings go. Default: stderr. */
  warn?: (line: string) => void;
  /** Injectable for tests. Default: real timer, cancelled by `stop()`. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  chatId?: string;
}

export interface FakeChannel extends Channel {
  /** Resolves when the whole transcript has been replayed and the last flush has settled
   *  (or the replay was stopped). Rejects only if the replay itself breaks. */
  readonly done: Promise<void>;
  attachReporter(reporter: Drainable): void;
}

export function parseTranscript(content: string): TranscriptLine[] {
  const out: TranscriptLine[] = [];
  content.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (line === '') return;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(line) as Record<string, unknown>;
    } catch {
      throw new Error(`Transcript line ${i + 1} is not valid JSON: ${line}`);
    }
    if (typeof v.t !== 'number' || !Number.isFinite(v.t)) {
      throw new Error(`Transcript line ${i + 1}: "t" (seconds from start) must be a number`);
    }
    if (v.flush === true) {
      out.push({ t: v.t, flush: true });
      return;
    }
    if (typeof v.senderId !== 'string' || typeof v.senderName !== 'string' || typeof v.text !== 'string') {
      throw new Error(`Transcript line ${i + 1}: needs senderId, senderName and text (or flush: true)`);
    }
    out.push({
      t: v.t,
      senderId: v.senderId,
      senderName: v.senderName,
      text: v.text,
      ...(typeof v.replyTo === 'string' ? { replyTo: v.replyTo } : {}),
    });
  });
  return out;
}

/** `prefix: text`, with continuation lines indented so multi-line messages stay readable. */
function formatLine(prefix: string, text: string): string {
  const pad = ' '.repeat(prefix.length + 2);
  return `${prefix}: ${text.split('\n').join(`\n${pad}`)}`;
}

/**
 * Replays a JSONL transcript as if it were a group chat and prints both directions to
 * stdout, so a run reads as a conversation.
 *
 * - Message ids are one incrementing counter shared by inbound and outbound messages,
 *   like in a real chat. It starts after the number of events already stored for the
 *   chat, so re-running against an existing database cannot reuse an old id.
 * - `replyTo: "D1"` resolves to `decisions.announced_external_id` of D1.
 * - `{t, flush: true}` forces `intake.flush()`, then waits until the build queue is idle,
 *   the bus has settled and the reporter has sent everything, before the next line.
 */
export function createFakeChannel(deps: FakeChannelDeps): FakeChannel {
  const { q, intake, buildQueue, bus } = deps;
  const chatId = deps.chatId ?? FAKE_CHAT_ID;
  const write = deps.write ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const warn = deps.warn ?? ((line: string) => void process.stderr.write(`${line}\n`));
  const now = deps.now ?? Date.now;
  const speed = deps.speed > 0 ? deps.speed : 1;

  let reporter = deps.reporter;
  let stopped = false;
  let started = false;
  let nextId = q.listEvents({ chatId }).length + 1;
  let wake: (() => void) | undefined;

  const defaultSleep = (ms: number): Promise<void> =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        wake = undefined;
        resolve();
      }, ms);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  const sleep = deps.sleep ?? defaultSleep;

  let resolveDone!: () => void;
  let rejectDone!: (err: unknown) => void;
  const done = new Promise<void>((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // `done` is optional to await; never let it become an unhandled rejection.
  done.catch(() => {});

  /** Everything caused by the messages so far has been processed, built and reported. */
  async function settle(): Promise<void> {
    await intake.flush();
    // Two passes: a build finishing can emit events whose handlers enqueue more work.
    for (let pass = 0; pass < 2; pass++) {
      await bus.settled();
      await buildQueue.idle();
      await bus.settled();
      await reporter?.drain();
    }
  }

  function resolveReplyTo(replyTo: string | undefined): { id?: string; label?: string } {
    if (replyTo === undefined) return {};
    const decision = q.getDecision(replyTo);
    if (decision?.announcedExternalId) return { id: decision.announcedExternalId, label: replyTo };
    if (/^D\d+$/.test(replyTo)) {
      warn(
        `[fake] replyTo "${replyTo}": ${decision ? 'decision was never announced' : 'no such decision'}; sending without a reply id`,
      );
      return {};
    }
    // Not a decision id: treat it as a literal message id.
    return { id: replyTo, label: `#${replyTo}` };
  }

  async function replay(lines: TranscriptLine[], onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
    let prevT = 0;
    for (const line of lines) {
      if (stopped) return;
      const waitMs = ((line.t - prevT) * 1000) / speed;
      prevT = Math.max(prevT, line.t);
      if (waitMs > 0) await sleep(waitMs);
      if (stopped) return;

      if ('flush' in line) {
        await settle();
        continue;
      }
      const reply = resolveReplyTo(line.replyTo);
      const message: InboundMessage = {
        externalId: String(nextId++),
        chatId,
        senderId: line.senderId,
        senderName: line.senderName,
        text: line.text,
        ...(reply.id !== undefined ? { replyToExternalId: reply.id } : {}),
        timestamp: now(),
      };
      write(formatLine(reply.label ? `${line.senderName} (re ${reply.label})` : line.senderName, line.text));
      try {
        await onMessage(message);
      } catch (err) {
        warn(`[fake] inbound handler failed for message ${message.externalId}: ${String(err)}`);
      }
    }
  }

  return {
    name: 'fake',
    done,

    attachReporter(r: Drainable): void {
      reporter = r;
    },

    async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
      if (started) throw new Error('Fake channel already started');
      started = true;
      let lines: TranscriptLine[];
      if (deps.lines) lines = deps.lines;
      else if (deps.transcriptPath) lines = parseTranscript(readFileSync(deps.transcriptPath, 'utf8'));
      else throw new Error('Fake channel needs a transcript (FAKE_TRANSCRIPT)');
      // The replay runs in the background; await `done` to know when it has finished.
      replay(lines, onMessage).then(resolveDone, (err: unknown) => {
        warn(`[fake] replay failed: ${String(err)}`);
        rejectDone(err);
      });
    },

    async send(m: OutboundMessage): Promise<{ externalId: string }> {
      const externalId = String(nextId++);
      let prefix = 'factory';
      if (m.replyToExternalId !== undefined) {
        const target = q.getEventByExternalId(m.chatId, m.replyToExternalId);
        if (target && target.direction === 'in') prefix = `factory (to ${target.senderName})`;
      }
      write(formatLine(prefix, m.text));
      return { externalId };
    },

    async stop(): Promise<void> {
      stopped = true;
      wake?.();
      if (!started) resolveDone();
    },
  };
}
