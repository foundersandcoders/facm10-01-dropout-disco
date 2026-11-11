// Offline demo: replays test/transcripts/basic.jsonl through the real wiring (fake
// channel, ingest, debounce, apply, spec commits, build queue, reporter) with the four
// model-backed parts replaced by scripted stand-ins. Needs no API key. `npm run demo`.
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';
import { createFactory, describeState } from '../src/factory.js';
import { scriptedClassifier, scriptedCoder, scriptedSpecWriter, scriptedValidator } from '../test/support/scripted.js';

const dir = mkdtempSync(join(tmpdir(), 'factory-demo-'));
const config = loadConfig({
  CHANNEL: 'fake',
  ALLOWED_SENDERS: 'u1,u2,u3',
  FAKE_SPEED: '1000',
  DB_PATH: join(dir, 'factory.db'),
  PRODUCT_DIR: join(dir, 'product'),
  PREVIEW_PORT: '0',
  PREVIEW_URL: 'http://localhost:4173',
});
const factory = createFactory(config, {
  classifier: scriptedClassifier,
  specWriter: scriptedSpecWriter,
  coder: scriptedCoder(),
  validator: scriptedValidator(),
  scenariosDir: join(dir, 'scenarios'),
  previewDir: join(dir, 'preview'),
  promptLogDir: join(dir, 'coder-prompts'),
  log: () => {},
});
await factory.start();
await factory.done();
console.log(`\n${describeState(factory, config.productDir)}\n(workspace: ${dir})`);
await factory.stop();
process.exit(0);
