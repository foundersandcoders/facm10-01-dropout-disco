import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  createChannel,
  createFakeChannel,
  createIngest,
  createTelegramChannel,
  createWhatsAppChannel,
  mapTelegramMessage,
  parseTranscript,
  type TelegramBotLike,
  type TelegramMessageLike,
  type TranscriptLine,
} from '../src/channels/index.js';
import { loadConfig } from '../src/config.js';
import { createQueries, openDb } from '../src/db/index.js';
import type { InboundMessage, Intake } from '../src/types.js';

const BASIC = join(dirname(fileURLToPath(import.meta.url)), 'transcripts', 'basic.jsonl');

function setup(lines: TranscriptLine[], opts: { allowed?: string[]; speed?: number } = {}) {
  const q = createQueries(openDb(':memory:'));
  const log: string[] = []; // order of everything that happened
  const out: string[] = [];
  const warnings: string[] = [];
  const sleeps: number[] = [];
  const intake: Intake = {
    onEvent: (id: number) => void log.push(`onEvent:${id}`),
    flush: async () => void log.push('flush'),
  };
  const buildQueue = { enqueue: () => {}, idle: async () => void log.push('idle') };
  const bus = { settled: async () => void log.push('settled') };
  const reporter = { drain: async () => void log.push('drain') };
  const channel = createFakeChannel({
    lines,
    speed: opts.speed ?? 100,
    q,
    intake,
    buildQueue,
    bus,
    reporter,
    write: (l) => void out.push(l),
    warn: (l) => void warnings.push(l),
    sleep: async (ms) => void sleeps.push(ms),
    now: () => 1_000,
  });
  const ingest = createIngest({
    config: { allowedSenders: opts.allowed ?? ['u1', 'u2'] },
    q,
    intake,
    channelName: 'fake',
  });
  return { q, log, out, warnings, sleeps, intake, channel, ingest };
}

const msg = (t: number, senderId: string, senderName: string, text: string, replyTo?: string): TranscriptLine => ({
  t,
  senderId,
  senderName,
  text,
  ...(replyTo ? { replyTo } : {}),
});

describe('ingest', () => {
  it('writes the event row first, then tells intake', async () => {
    const q = createQueries(openDb(':memory:'));
    const seen: Array<{ id: number; stored: boolean }> = [];
    const ingest = createIngest({
      config: { allowedSenders: ['u1'] },
      q,
      intake: { onEvent: (id) => void seen.push({ id, stored: q.getEvent(id) !== undefined }) },
      channelName: 'telegram',
    });
    await ingest({
      externalId: '77',
      chatId: '-100',
      senderId: 'u1',
      senderName: 'Mina',
      text: 'hello',
      replyToExternalId: '70',
      timestamp: 123,
    });
    expect(seen).toEqual([{ id: 1, stored: true }]);
    expect(q.getEvent(1)).toMatchObject({
      channel: 'telegram',
      chatId: '-100',
      externalId: '77',
      direction: 'in',
      senderId: 'u1',
      senderName: 'Mina',
      text: 'hello',
      replyToExternalId: '70',
      allowed: true,
      createdAt: 123,
      processedAt: null,
    });
  });

  it('logs but does not act on senders outside the allowlist', async () => {
    const q = createQueries(openDb(':memory:'));
    const seen: number[] = [];
    const ingest = createIngest({
      config: { allowedSenders: ['u1'] },
      q,
      intake: { onEvent: (id) => void seen.push(id) },
      channelName: 'fake',
    });
    await ingest({ externalId: '1', chatId: 'c', senderId: 'stranger', senderName: 'X', text: 'hi', timestamp: 1 });
    expect(seen).toEqual([]);
    expect(q.listEvents()).toHaveLength(1);
    expect(q.getEvent(1)?.allowed).toBe(false);
    expect(q.listUnprocessedEvents()).toEqual([]);
  });

  it('honours the * wildcard', async () => {
    const q = createQueries(openDb(':memory:'));
    const seen: number[] = [];
    const ingest = createIngest({
      config: { allowedSenders: ['*'] },
      q,
      intake: { onEvent: (id) => void seen.push(id) },
      channelName: 'fake',
    });
    await ingest({ externalId: '1', chatId: 'c', senderId: 'anyone', senderName: 'X', text: 'hi', timestamp: 1 });
    expect(seen).toEqual([1]);
  });
});

describe('fake channel', () => {
  it('parses the basic transcript', () => {
    const lines = parseTranscript(readFileSync(BASIC, 'utf8'));
    expect(lines).toHaveLength(17);
    expect(lines.filter((l) => 'flush' in l)).toHaveLength(5);
    expect(lines[3]).toEqual({ t: 20, senderId: 'u3', senderName: 'Jo', text: 'link is fine', replyTo: 'D1' });
    expect(() => parseTranscript('{"t":0,"text":"no sender"}')).toThrow(/line 1/);
    expect(() => parseTranscript('not json')).toThrow(/line 1/);
  });

  it('replays messages in order, scaled by the speed multiplier', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'one'), msg(5, 'u2', 'Alex', 'two'), msg(15, 'u1', 'Mina', 'three')], {
      speed: 100,
    });
    await s.channel.start(s.ingest);
    await s.channel.done;

    expect(s.q.listEvents().map((e) => [e.senderName, e.text, e.externalId])).toEqual([
      ['Mina', 'one', '1'],
      ['Alex', 'two', '2'],
      ['Mina', 'three', '3'],
    ]);
    expect(s.out).toEqual(['Mina: one', 'Alex: two', 'Mina: three']);
    expect(s.sleeps).toEqual([50, 100]); // 5s and 10s at 100x
    expect(s.log).toEqual(['onEvent:1', 'onEvent:2', 'onEvent:3']);
    expect(s.q.getEvent(1)).toMatchObject({ channel: 'fake', chatId: 'fake', createdAt: 1_000 });
  });

  it('on a flush line: intake.flush, then build queue, bus and reporter, before the next line', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'one'), { t: 1, flush: true }, msg(2, 'u2', 'Alex', 'two')]);
    await s.channel.start(s.ingest);
    await s.channel.done;

    expect(s.log[0]).toBe('onEvent:1');
    expect(s.log[1]).toBe('flush');
    expect(s.log[s.log.length - 1]).toBe('onEvent:2');
    const between = s.log.slice(2, -1);
    expect(between).toContain('idle');
    expect(between).toContain('settled');
    expect(between[between.length - 1]).toBe('drain');
    expect(between.indexOf('idle')).toBeLessThan(between.lastIndexOf('drain'));
  });

  it('really waits for a slow flush before replaying the next line', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'one'), { t: 1, flush: true }, msg(2, 'u2', 'Alex', 'two')]);
    let release!: () => void;
    s.intake.flush = () =>
      new Promise<void>((resolve) => {
        release = resolve;
      });
    await s.channel.start(s.ingest);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.out).toEqual(['Mina: one']);
    release();
    await s.channel.done;
    expect(s.out).toEqual(['Mina: one', 'Alex: two']);
  });

  it('resolves replyTo "D1" to the announcement made during the flush', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'idea'), { t: 1, flush: true }, msg(2, 'u2', 'Alex', 'link is fine', 'D1')]);
    // Stand-in for intake + reporter: the flush raises D1 and announces it.
    s.intake.flush = async () => {
      const id = s.q.insertDecision({ id: 'D1', question: 'Link or login?', options: [], chosen: 'link', status: 'assumed', source: 'intake' });
      const { externalId } = await s.channel.send({ chatId: 'fake', text: 'D1: Link or login?\nsecond line' });
      s.q.setDecisionAnnounced(id, externalId);
    };
    await s.channel.start(s.ingest);
    await s.channel.done;

    expect(s.out).toEqual(['Mina: idea', 'factory: D1: Link or login?\n         second line', 'Alex (re D1): link is fine']);
    const reply = s.q.listEvents({ direction: 'in' })[1];
    expect(reply?.replyToExternalId).toBe('2'); // ids: 1 = Mina, 2 = factory, 3 = Alex
    expect(reply?.externalId).toBe('3');
    expect(s.warnings).toEqual([]);
  });

  it('replays without a reply id, with a warning, when the decision is unknown or unannounced', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'a', 'D9'), msg(1, 'u1', 'Mina', 'b', 'D1')]);
    s.q.insertDecision({ id: 'D1', question: 'q', options: [], chosen: 'x', status: 'assumed', source: 'intake' });
    await s.channel.start(s.ingest);
    await s.channel.done;

    expect(s.q.listEvents().map((e) => e.replyToExternalId)).toEqual([null, null]);
    expect(s.warnings).toHaveLength(2);
    expect(s.warnings[0]).toMatch(/D9.*no such decision/);
    expect(s.warnings[1]).toMatch(/D1.*never announced/);
    expect(s.out).toEqual(['Mina: a', 'Mina: b']);
  });

  it('send prints to the writer and returns incrementing ids; replies name the person', async () => {
    const s = setup([msg(0, 'u2', 'Alex', 'is the build done?')]);
    await s.channel.start(s.ingest);
    await s.channel.done;
    const a = await s.channel.send({ chatId: 'fake', text: 'Not yet.', replyToExternalId: '1' });
    const b = await s.channel.send({ chatId: 'fake', text: 'hello' });
    expect([a.externalId, b.externalId]).toEqual(['2', '3']);
    expect(s.out.slice(1)).toEqual(['factory (to Alex): Not yet.', 'factory: hello']);
  });

  it('does not reuse message ids left in the database by an earlier run', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'again')]);
    s.q.insertEvent({ channel: 'fake', chatId: 'fake', externalId: '1', direction: 'in', senderId: 'u1', senderName: 'Mina', text: 'old' });
    s.q.insertEvent({ channel: 'fake', chatId: 'fake', externalId: '2', direction: 'out', senderId: 'factory', senderName: 'factory', text: 'old' });
    const lines = [msg(0, 'u1', 'Mina', 'again')];
    const channel = createFakeChannel({
      lines,
      speed: 100,
      q: s.q,
      intake: s.intake,
      buildQueue: { idle: async () => {} },
      bus: { settled: async () => {} },
      write: () => {},
      sleep: async () => {},
    });
    await channel.start(s.ingest);
    await channel.done;
    expect(s.q.listEvents().map((e) => e.externalId)).toEqual(['1', '2', '3']);
  });

  it('keeps going when the inbound handler throws, and stop() ends the replay', async () => {
    const s = setup([msg(0, 'u1', 'Mina', 'one'), msg(1, 'u1', 'Mina', 'two'), msg(2, 'u1', 'Mina', 'three')]);
    const got: string[] = [];
    await s.channel.start(async (m: InboundMessage) => {
      got.push(m.text);
      if (m.text === 'one') throw new Error('boom');
      if (m.text === 'two') await s.channel.stop();
    });
    await s.channel.done;
    expect(got).toEqual(['one', 'two']);
    expect(s.warnings[0]).toMatch(/boom/);
  });

  it('stop() cancels a real pending sleep so the process can exit', async () => {
    const q = createQueries(openDb(':memory:'));
    const channel = createFakeChannel({
      lines: [msg(3600, 'u1', 'Mina', 'far away')],
      speed: 1,
      q,
      intake: { flush: async () => {} },
      buildQueue: { idle: async () => {} },
      bus: { settled: async () => {} },
      write: () => {},
    });
    const got: string[] = [];
    await channel.start(async (m) => void got.push(m.text));
    await channel.stop();
    await channel.done;
    expect(got).toEqual([]);
  });

  it('createChannel picks the adapter from config', async () => {
    const q = createQueries(openDb(':memory:'));
    const base = {
      q,
      intake: { onEvent: () => {}, flush: async () => {} },
      buildQueue: { enqueue: () => {}, idle: async () => {} },
      bus: { settled: async () => {} },
    };
    const out: string[] = [];
    const fake = createChannel({
      ...base,
      config: loadConfig({ CHANNEL: 'fake', FAKE_TRANSCRIPT: BASIC, FAKE_SPEED: '100000' }),
      write: (l) => void out.push(l),
      sleep: async () => {},
    });
    expect(fake.name).toBe('fake');
    fake.attachReporter({ drain: async () => {} });
    await fake.start(createIngest({ config: { allowedSenders: ['*'] }, q, intake: base.intake, channelName: fake.name }));
    await fake.done;
    expect(q.listEvents({ direction: 'in' })).toHaveLength(12);
    expect(out[0]).toBe('Mina: ok idea: a shared shopping list web app. add items, tick them off');

    expect(createChannel({ ...base, config: loadConfig({ CHANNEL: 'telegram' }) }).name).toBe('telegram');
    const wa = createChannel({ ...base, config: loadConfig({ CHANNEL: 'whatsapp' }) });
    expect(wa.name).toBe('whatsapp');
    await expect(wa.start(async () => {})).rejects.toThrow(/not implemented/);
  });
});

describe('whatsapp stub', () => {
  it('throws on start', async () => {
    const wa = createWhatsAppChannel();
    await expect(wa.start(async () => {})).rejects.toThrow(/not implemented/);
    await expect(wa.send({ chatId: 'x', text: 'y' })).rejects.toThrow(/not implemented/);
    await wa.stop();
  });
});

const tgMessage = (over: Partial<TelegramMessageLike> = {}): TelegramMessageLike => ({
  message_id: 42,
  date: 1_700_000_000,
  chat: { id: -1001234, type: 'supergroup', title: 'Factory' },
  from: { id: 555, is_bot: false, first_name: 'Mina', last_name: 'K' },
  text: 'hello',
  ...over,
});

describe('telegram mapping', () => {
  it('maps ids to strings and seconds to ms', () => {
    expect(mapTelegramMessage(tgMessage())).toEqual({
      externalId: '42',
      chatId: '-1001234',
      senderId: '555',
      senderName: 'Mina K',
      text: 'hello',
      timestamp: 1_700_000_000_000,
    });
  });

  it('maps reply-to', () => {
    expect(mapTelegramMessage(tgMessage({ reply_to_message: { message_id: 40 } }))?.replyToExternalId).toBe('40');
  });

  it('does not treat a forum topic root as a reply', () => {
    const inTopic = { is_topic_message: true, message_thread_id: 7 } as const;
    expect(mapTelegramMessage(tgMessage({ ...inTopic, reply_to_message: { message_id: 7 } }))?.replyToExternalId).toBeUndefined();
    expect(mapTelegramMessage(tgMessage({ ...inTopic, reply_to_message: { message_id: 9 } }))?.replyToExternalId).toBe('9');
  });

  it('uses the caption when there is no text, and falls back for names', () => {
    expect(mapTelegramMessage(tgMessage({ text: undefined, caption: 'look' }))?.text).toBe('look');
    expect(mapTelegramMessage(tgMessage({ from: { id: 5, first_name: 'Jo' } }))?.senderName).toBe('Jo');
    expect(mapTelegramMessage(tgMessage({ from: { id: 5, first_name: '', username: 'jo_x' } }))?.senderName).toBe('jo_x');
  });

  it('skips messages without a sender or without text', () => {
    expect(mapTelegramMessage(tgMessage({ from: undefined }))).toBeNull();
    expect(mapTelegramMessage(tgMessage({ text: undefined }))).toBeNull();
    expect(mapTelegramMessage(tgMessage({ text: '   ' }))).toBeNull();
  });
});

/** Stand-in for grammY's Bot. This checks our wiring, not Telegram. */
function stubBot(botInfo: TelegramBotLike['botInfo'] = { username: 'factory_bot', can_read_all_group_messages: true }) {
  const calls: unknown[][] = [];
  let handler: ((ctx: { message: TelegramMessageLike }) => unknown) | undefined;
  let stopPolling!: () => void;
  let sendImpl = async (): Promise<{ message_id: number }> => ({ message_id: 900 });
  const bot: TelegramBotLike = {
    botInfo,
    init: async () => void calls.push(['init']),
    on: (filter, h) => {
      calls.push(['on', filter]);
      handler = h;
    },
    catch: () => void calls.push(['catch']),
    start: (options) => {
      calls.push(['start', options?.allowed_updates]);
      void options?.onStart?.();
      return new Promise<void>((resolve) => {
        stopPolling = resolve;
      });
    },
    stop: async () => {
      calls.push(['stop']);
      stopPolling();
    },
    api: {
      sendMessage: async (chatId, text, other) => {
        calls.push(['sendMessage', chatId, text, other]);
        return sendImpl();
      },
    },
  };
  return {
    bot,
    calls,
    deliver: async (m: TelegramMessageLike) => handler?.({ message: m }),
    setSend: (f: typeof sendImpl) => {
      sendImpl = f;
    },
  };
}

describe('telegram adapter (with a stand-in bot)', () => {
  it('starts polling for messages only, forwards messages of the configured chat, and stops', async () => {
    const stub = stubBot();
    const channel = createTelegramChannel({ token: 't', chatId: '-1001234', createBot: () => stub.bot, log: () => {} });
    const got: InboundMessage[] = [];
    await channel.start(async (m) => void got.push(m));
    expect(stub.calls.map((c) => c[0])).toEqual(['on', 'catch', 'init', 'start']);
    expect(stub.calls[3]).toEqual(['start', ['message']]);

    await stub.deliver(tgMessage());
    await stub.deliver(tgMessage({ message_id: 43, chat: { id: -999, type: 'group', title: 'Other' } }));
    await stub.deliver(tgMessage({ message_id: 44, chat: { id: 555, type: 'private', first_name: 'Mina' } }));
    expect(got.map((m) => m.externalId)).toEqual(['42']);

    await channel.stop();
    await channel.done;
    expect(stub.calls[stub.calls.length - 1]).toEqual(['stop']);
  });

  it('without a chat id: ignores private chats and locks on to the first group', async () => {
    const stub = stubBot();
    const logs: string[] = [];
    const channel = createTelegramChannel({ token: 't', createBot: () => stub.bot, log: (l) => void logs.push(l) });
    const got: InboundMessage[] = [];
    await channel.start(async (m) => void got.push(m));
    await stub.deliver(tgMessage({ message_id: 1, chat: { id: 555, type: 'private', first_name: 'Mina' } }));
    await stub.deliver(tgMessage({ message_id: 2, chat: { id: -10, type: 'group', title: 'A' } }));
    await stub.deliver(tgMessage({ message_id: 3, chat: { id: -20, type: 'group', title: 'B' } }));
    await stub.deliver(tgMessage({ message_id: 4, chat: { id: -10, type: 'group', title: 'A' } }));
    expect(got.map((m) => m.externalId)).toEqual(['2', '4']);
    expect(logs.join('\n')).toMatch(/TELEGRAM_CHAT_ID=-10/);
    await channel.stop();
  });

  it('warns when privacy mode is on', async () => {
    const stub = stubBot({ username: 'factory_bot', can_read_all_group_messages: false });
    const logs: string[] = [];
    const channel = createTelegramChannel({ token: 't', chatId: '1', createBot: () => stub.bot, log: (l) => void logs.push(l) });
    await channel.start(async () => {});
    expect(logs.join('\n')).toMatch(/privacy mode is ON/);
    await channel.stop();
  });

  it('sends with reply_parameters and returns the message id as a string', async () => {
    const stub = stubBot();
    const channel = createTelegramChannel({ token: 't', chatId: '-1', createBot: () => stub.bot, log: () => {} });
    await channel.start(async () => {});
    expect(await channel.send({ chatId: '-1', text: 'hi', replyToExternalId: '40' })).toEqual({ externalId: '900' });
    expect(await channel.send({ chatId: '-1', text: 'x'.repeat(5000) })).toEqual({ externalId: '900' });
    const sends = stub.calls.filter((c) => c[0] === 'sendMessage');
    expect(sends[0]).toEqual(['sendMessage', '-1', 'hi', { reply_parameters: { message_id: 40, allow_sending_without_reply: true } }]);
    expect(sends[1]?.[3]).toBeUndefined();
    expect((sends[1]?.[2] as string).length).toBe(4096);

    stub.setSend(async () => {
      throw new Error('network down');
    });
    await expect(channel.send({ chatId: '-1', text: 'hi' })).rejects.toThrow('network down');
    await channel.stop();
  });

  it('refuses to start without a token, and to send before start', async () => {
    const channel = createTelegramChannel({ token: '' });
    await expect(channel.start(async () => {})).rejects.toThrow(/TELEGRAM_BOT_TOKEN/);
    await expect(channel.send({ chatId: '1', text: 'x' })).rejects.toThrow(/not started/);
  });
});
