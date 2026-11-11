import { loadConfig, loadDotEnv } from './config.js';
import { createFactory, describeState } from './factory.js';

async function main(): Promise<void> {
  loadDotEnv();
  const config = loadConfig();
  if (!config.anthropicApiKey) {
    console.error('[main] warning: ANTHROPIC_API_KEY is not set; intake cannot classify messages without model access.');
  }
  if (config.allowedSenders.length === 0) {
    console.error('[main] warning: ALLOWED_SENDERS is empty; every message will be logged and ignored.');
  }
  const factory = createFactory(config);

  const shutdown = async (code: number): Promise<void> => {
    await factory.stop();
    process.exit(code);
  };
  process.on('SIGINT', () => void shutdown(130));
  process.on('SIGTERM', () => void shutdown(143));

  console.error(
    `[main] channel=${config.channel} product=${config.productDir} db=${config.dbPath} preview=${config.previewUrl}`,
  );
  await factory.start();
  // Fake: resolves when the transcript has been replayed. Telegram: when polling ends.
  await factory.done();
  if (config.channel === 'fake') console.log(`\n${describeState(factory, config.productDir)}`);
  await shutdown(0);
}

main().catch((err) => {
  console.error('[main] fatal:', err);
  process.exit(1);
});
