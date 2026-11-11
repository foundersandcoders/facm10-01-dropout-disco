import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

export type ChannelName = 'fake' | 'telegram' | 'whatsapp';

export interface Config {
  anthropicApiKey: string;
  intakeModel: string;
  channel: ChannelName;
  telegramBotToken: string;
  /** Optional. When set, the telegram adapter only listens to this group chat. */
  telegramChatId: string;
  /** Sender ids. `['*']` allows everyone; empty allows nobody. */
  allowedSenders: string[];
  debounceMs: number;
  debounceMaxMs: number;
  maxRounds: number;
  passThreshold: number;
  maxOutboundPerHour: number;
  /** Absolute path of the product repo. */
  productDir: string;
  previewPort: number;
  previewUrl: string;
  /** Absolute path, or ':memory:'. */
  dbPath: string;
  /** Fake channel: transcript to replay (absolute path). */
  fakeTranscript: string;
  /** Fake channel: time multiplier. 100 means 1s of transcript takes 10ms. */
  fakeSpeed: number;
}

type Env = Record<string, string | undefined>;

function num(env: Env, key: string, fallback: number): number {
  const raw = env[key];
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) throw new Error(`Config: ${key} must be a number, got "${raw}"`);
  return n;
}

function str(env: Env, key: string, fallback: string): string {
  const raw = env[key];
  return raw === undefined || raw.trim() === '' ? fallback : raw.trim();
}

/** Loads `.env` from the current directory into process.env, if present. Existing vars win. */
export function loadDotEnv(path = '.env'): void {
  if (existsSync(path)) process.loadEnvFile(path);
}

export function loadConfig(env: Env = process.env): Config {
  const channel = str(env, 'CHANNEL', 'fake');
  if (channel !== 'fake' && channel !== 'telegram' && channel !== 'whatsapp') {
    throw new Error(`Config: CHANNEL must be fake, telegram or whatsapp, got "${channel}"`);
  }
  const dbPath = str(env, 'DB_PATH', './data/factory.db');
  const previewPort = num(env, 'PREVIEW_PORT', 4173);
  const passThreshold = num(env, 'PASS_THRESHOLD', 0.8);
  if (passThreshold < 0 || passThreshold > 1) {
    throw new Error(`Config: PASS_THRESHOLD must be between 0 and 1, got ${passThreshold}`);
  }
  return {
    anthropicApiKey: str(env, 'ANTHROPIC_API_KEY', ''),
    intakeModel: str(env, 'INTAKE_MODEL', 'claude-opus-5-5'),
    channel,
    telegramBotToken: str(env, 'TELEGRAM_BOT_TOKEN', ''),
    telegramChatId: str(env, 'TELEGRAM_CHAT_ID', ''),
    allowedSenders: str(env, 'ALLOWED_SENDERS', '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
    debounceMs: num(env, 'DEBOUNCE_MS', 90_000),
    debounceMaxMs: num(env, 'DEBOUNCE_MAX_MS', 300_000),
    maxRounds: num(env, 'MAX_ROUNDS', 3),
    passThreshold,
    maxOutboundPerHour: num(env, 'MAX_OUTBOUND_PER_HOUR', 12),
    productDir: resolve(str(env, 'PRODUCT_DIR', './product')),
    previewPort,
    previewUrl: str(env, 'PREVIEW_URL', `http://localhost:${previewPort}`),
    dbPath: dbPath === ':memory:' ? dbPath : resolve(dbPath),
    fakeTranscript: resolve(str(env, 'FAKE_TRANSCRIPT', 'test/transcripts/basic.jsonl')),
    fakeSpeed: num(env, 'FAKE_SPEED', 100),
  };
}

export function isAllowedSender(config: Pick<Config, 'allowedSenders'>, senderId: string): boolean {
  return config.allowedSenders.includes('*') || config.allowedSenders.includes(senderId);
}

/**
 * Names of env vars that must never reach the coder or validator child processes
 * (FACTORY.md section 7: "no factory secrets in its environment").
 */
export const FACTORY_ENV_KEYS = [
  'ANTHROPIC_API_KEY',
  'INTAKE_MODEL',
  'CHANNEL',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_CHAT_ID',
  'ALLOWED_SENDERS',
  'DEBOUNCE_MS',
  'DEBOUNCE_MAX_MS',
  'MAX_ROUNDS',
  'PASS_THRESHOLD',
  'MAX_OUTBOUND_PER_HOUR',
  'PRODUCT_DIR',
  'PREVIEW_PORT',
  'PREVIEW_URL',
  'DB_PATH',
  'FAKE_TRANSCRIPT',
  'FAKE_SPEED',
] as const;
