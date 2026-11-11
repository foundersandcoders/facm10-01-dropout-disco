import { Bot, GrammyError, HttpError } from 'grammy';
import type { Message } from 'grammy/types';
import type { Channel, InboundMessage, OutboundMessage } from '../types.js';

/**
 * Telegram adapter: long polling, one group chat. Uses grammY (checked against the
 * installed grammy 1.46.0 typings and grammy.dev/guide/errors, grammy.dev/guide/deployment-types).
 *
 * - `bot.start()` returns a promise that only resolves once the bot is stopped, so it is
 *   not awaited in `start()`. `bot.init()` is awaited first so a bad token fails loudly.
 * - Without `bot.catch`, grammY's default handler stops the bot on the first middleware
 *   error. We install one that logs and keeps polling.
 * - Errors from `bot.api.sendMessage` are ordinary rejections (GrammyError / HttpError),
 *   not routed through `bot.catch`; `send` lets them reject and the reporter logs them.
 * - Replies use `reply_parameters` (`reply_to_message_id` is deprecated).
 * - The bot's privacy mode must be OFF to see ordinary group messages. See README.md.
 */

/** Telegram's limit for a text message. */
const MAX_TEXT = 4096;

/** The parts of a Telegram message this adapter reads. grammY's `Message` satisfies it. */
export type TelegramMessageLike = Pick<Message, 'message_id' | 'date' | 'chat'> & {
  from?: { id: number; is_bot?: boolean; first_name: string; last_name?: string; username?: string };
  text?: string;
  caption?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { message_id: number };
};

/**
 * Pure mapping from a Telegram message to the factory's InboundMessage.
 * Returns null for messages the factory cannot use: no human sender (channel posts,
 * anonymous admins), or no text (stickers, joins, photos without a caption).
 *
 * senderId = Telegram user id, chatId = chat id, externalId = message id, all as strings.
 */
export function mapTelegramMessage(msg: TelegramMessageLike): InboundMessage | null {
  if (!msg.from) return null;
  const text = msg.text ?? msg.caption;
  if (text === undefined || text.trim() === '') return null;

  const fullName = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').trim();
  const senderName = fullName || msg.from.username || String(msg.from.id);

  // In forum topics every message "replies" to the topic's root message. That is not a
  // real reply, so it must not be matched against decision announcements.
  const reply = msg.reply_to_message;
  const isTopicRoot =
    msg.is_topic_message === true && reply !== undefined && reply.message_id === msg.message_thread_id;

  return {
    externalId: String(msg.message_id),
    chatId: String(msg.chat.id),
    senderId: String(msg.from.id),
    senderName,
    text,
    ...(reply && !isTopicRoot ? { replyToExternalId: String(reply.message_id) } : {}),
    timestamp: msg.date * 1000, // Telegram sends unix seconds
  };
}

/** The subset of grammY's `Bot` this adapter uses; lets tests pass a stand-in. */
export interface TelegramBotLike {
  init(): Promise<void>;
  readonly botInfo: { username?: string; can_read_all_group_messages?: boolean };
  on(filter: 'message', handler: (ctx: { message: TelegramMessageLike }) => unknown): unknown;
  catch(handler: (err: { error: unknown }) => unknown): void;
  start(options?: {
    allowed_updates?: ReadonlyArray<'message'>;
    onStart?: () => void | Promise<void>;
  }): Promise<void>;
  stop(): Promise<void>;
  readonly api: {
    sendMessage(
      chatId: number | string,
      text: string,
      other?: { reply_parameters?: { message_id: number; allow_sending_without_reply?: boolean } },
    ): Promise<{ message_id: number }>;
  };
}

export interface TelegramChannelDeps {
  token: string;
  /** When set, only this chat is listened to. When empty, see `start()` and README.md. */
  chatId?: string;
  /** For tests. Default: a real grammY Bot. */
  createBot?: (token: string) => TelegramBotLike;
  log?: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}

export interface TelegramChannel extends Channel {
  /** Resolves when polling has ended (after `stop()`, or if polling crashed). */
  readonly done: Promise<void>;
}

function describeError(err: unknown): string {
  if (err instanceof GrammyError) return `Telegram API error ${err.error_code}: ${err.description}`;
  if (err instanceof HttpError) return `could not reach Telegram: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

export function createTelegramChannel(deps: TelegramChannelDeps): TelegramChannel {
  const log = deps.log ?? ((line: string) => console.error(line));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const createBot = deps.createBot ?? ((token: string) => new Bot(token) as unknown as TelegramBotLike);

  let bot: TelegramBotLike | undefined;
  let polling: Promise<void> | undefined;
  /** The one chat we listen to. Fixed by config, or locked to the first group seen. */
  let chatId = deps.chatId?.trim() || undefined;

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  function accepts(msg: TelegramMessageLike): boolean {
    const id = String(msg.chat.id);
    if (chatId !== undefined) return id === chatId;
    // No TELEGRAM_CHAT_ID: never act on private chats; lock on to the first group that speaks.
    if (msg.chat.type !== 'group' && msg.chat.type !== 'supergroup') return false;
    chatId = id;
    log(`[telegram] TELEGRAM_CHAT_ID not set; listening to the first group seen: ${id}. Set TELEGRAM_CHAT_ID=${id} to pin it.`);
    return true;
  }

  return {
    name: 'telegram',
    done,

    async start(onMessage: (m: InboundMessage) => Promise<void>): Promise<void> {
      if (bot) throw new Error('Telegram channel already started');
      if (!deps.token) throw new Error('TELEGRAM_BOT_TOKEN is required when CHANNEL=telegram');
      const b = createBot(deps.token);

      b.on('message', async (ctx) => {
        if (!accepts(ctx.message)) return;
        const m = mapTelegramMessage(ctx.message);
        if (m) await onMessage(m);
      });
      // Middleware errors (i.e. a failing onMessage) land here; log and keep polling.
      b.catch((err) => log(`[telegram] failed to handle an update: ${describeError(err.error)}`));

      await b.init(); // getMe: throws here on a bad token
      bot = b;
      if (b.botInfo.can_read_all_group_messages === false) {
        log(
          `[telegram] WARNING: privacy mode is ON for @${b.botInfo.username ?? 'this bot'}. It will only see commands and replies to itself. ` +
            'Turn it off with @BotFather /setprivacy, then remove and re-add the bot to the group.',
        );
      }

      // Resolve once polling has actually begun (onStart) or failed to begin.
      await new Promise<void>((resolve) => {
        polling = b
          .start({ allowed_updates: ['message'], onStart: () => resolve() })
          .catch((err: unknown) => log(`[telegram] long polling stopped: ${describeError(err)}`))
          .finally(() => {
            resolve();
            resolveDone();
          });
      });
    },

    async send(m: OutboundMessage): Promise<{ externalId: string }> {
      if (!bot) throw new Error('Telegram channel not started');
      const text = m.text.length > MAX_TEXT ? `${m.text.slice(0, MAX_TEXT - 1)}…` : m.text;
      const replyId = m.replyToExternalId === undefined ? NaN : Number(m.replyToExternalId);
      const other = Number.isInteger(replyId)
        ? // Still send if the message we reply to has been deleted.
          { reply_parameters: { message_id: replyId, allow_sending_without_reply: true } }
        : undefined;
      const b = bot;
      const attempt = () => b.api.sendMessage(m.chatId, text, other);
      try {
        return { externalId: String((await attempt()).message_id) };
      } catch (err) {
        // Flood control: Telegram says how long to wait. Retry once, then give up.
        const retryAfter = err instanceof GrammyError && err.error_code === 429 ? err.parameters.retry_after : undefined;
        if (retryAfter === undefined) throw err;
        await sleep((retryAfter + 1) * 1000);
        return { externalId: String((await attempt()).message_id) };
      }
    },

    async stop(): Promise<void> {
      if (!bot) {
        resolveDone();
        return;
      }
      await bot.stop();
      await polling;
    },
  };
}
