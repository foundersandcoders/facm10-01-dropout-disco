// npm run supervise: the factory and the CEO, restarted when the CEO asks for it.
//   npm run supervise              factory + CEO
//   npm run supervise -- --no-ceo  the factory only (it still honours restart requests)
// Ctrl-C stops both for good. Run it from the shell that has CLAUDE_CODE_OAUTH_TOKEN.
import { join } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { supervise } from '../src/supervisor.js';

loadDotEnv();
const config = loadConfig();
const root = join(import.meta.dirname, '..');
const tsx = join(root, 'node_modules', '.bin', 'tsx');
const s = supervise({
  cwd: root,
  env: process.env,
  factory: { name: 'factory', cmd: tsx, args: ['src/main.ts'], logFile: join(config.workDir, 'factory.log') },
  ceo: process.argv.includes('--no-ceo') ? undefined : { name: 'CEO', cmd: tsx, args: ['src/ceo/main.ts'], logFile: join(config.workDir, 'ceo', 'ceo.log') },
});
let signals = 0;
const onSignal = () => {
  if (++signals > 1) process.exit(130);
  console.log('\nstopping the factory and the CEO (Ctrl-C again to force)…');
  s.stop();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
process.exit(await s.done);
