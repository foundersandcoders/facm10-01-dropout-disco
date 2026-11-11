import type { Config } from '../config.js';
import type { Queries } from '../db/index.js';
import type { BuildQueue, Channel, Intake } from '../types.js';
import { createFakeChannel, type Drainable } from './fake.js';
import { createTelegramChannel } from './telegram.js';
import { createWhatsAppChannel } from './whatsapp.js';

export { createIngest, type IngestDeps } from './ingest.js';
export {
  createFakeChannel,
  parseTranscript,
  FAKE_CHAT_ID,
  type FakeChannel,
  type FakeChannelDeps,
  type TranscriptLine,
  type Drainable,
} from './fake.js';
export {
  createTelegramChannel,
  mapTelegramMessage,
  type TelegramChannel,
  type TelegramChannelDeps,
  type TelegramBotLike,
  type TelegramMessageLike,
} from './telegram.js';
export { createWhatsAppChannel } from './whatsapp.js';

/** What `createChannel` returns, whichever adapter is picked. */
export interface FactoryChannel extends Channel {
  /**
   * fake: resolves when the whole transcript has been replayed and the last flush settled.
   * telegram: resolves when polling ends. whatsapp: never resolves.
   */
  readonly done: Promise<void>;
  /**
   * The reporter is created after the channel (it needs the channel to send), so it is
   * handed over here. Only the fake channel uses it (to wait for sends on flush lines).
   */
  attachReporter(reporter: Drainable): void;
}

export interface CreateChannelDeps {
  config: Config;
  q: Queries;
  intake: Intake;
  buildQueue: BuildQueue;
  bus: { settled(): Promise<void> };
  reporter?: Drainable;
  /** Fake channel only: where the conversation is printed (default stdout). */
  write?: (line: string) => void;
  /** Fake channel only, for tests. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

/** Picks the adapter named by `config.channel`. */
export function createChannel(deps: CreateChannelDeps): FactoryChannel {
  const { config } = deps;
  switch (config.channel) {
    case 'fake':
      return createFakeChannel({
        transcriptPath: config.fakeTranscript,
        speed: config.fakeSpeed,
        q: deps.q,
        intake: deps.intake,
        buildQueue: deps.buildQueue,
        bus: deps.bus,
        reporter: deps.reporter,
        write: deps.write,
        sleep: deps.sleep,
        now: deps.now,
      });
    case 'telegram': {
      const channel = createTelegramChannel({ token: config.telegramBotToken, chatId: config.telegramChatId });
      return Object.assign(channel, { attachReporter: (_r: Drainable) => {} });
    }
    case 'whatsapp':
      return Object.assign(createWhatsAppChannel(), {
        done: new Promise<void>(() => {}),
        attachReporter: (_r: Drainable) => {},
      });
  }
}
