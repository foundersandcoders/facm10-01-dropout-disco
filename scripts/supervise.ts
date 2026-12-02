// npm run supervise: the factory and the CEO, restarted when the CEO asks for it or when
// they crash. Usually started for you by `npm run up` (in tmux session "factory").
//   npm run supervise              factory + CEO
//   npm run supervise -- --no-ceo  the factory only
// Ctrl-C stops both for good, and the watchdog leaves them stopped.
import { join } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { alive, clearMark, mark, paths, readPid, SESSIONS, syncAgentToken, tmuxHas, tmuxStart, writePid } from '../src/handsoff.js';
import { supervise } from '../src/supervisor.js';

loadDotEnv();
const config = loadConfig();
const p = paths(config.workDir);
const root = join(import.meta.dirname, '..');
const tsx = join(root, 'node_modules', '.bin', 'tsx');

// Save the shell's agent token on first start; fill it in when started without one.
const env = syncAgentToken(p, process.env);
if (!env['CLAUDE_CODE_OAUTH_TOKEN'] && !env['CODER_CLAUDE_CODE_OAUTH_TOKEN'] && !env['CODER_ANTHROPIC_API_KEY']) {
  console.error('[supervisor] no agent token in this shell and none saved yet: start it once from a shell where `claude -p` works');
}
writePid(p.supervisorPid);
clearMark(p.stoppedMark);
clearMark(p.gaveUpMark);

const s = supervise({
  cwd: root,
  env,
  factory: { name: 'factory', cmd: tsx, args: ['src/main.ts'], logFile: join(config.workDir, 'factory.log') },
  ceo: process.argv.includes('--no-ceo') ? undefined : { name: 'CEO', cmd: tsx, args: ['src/ceo/main.ts'], logFile: join(config.workDir, 'ceo', 'ceo.log') },
  onGiveUp: (why) => mark(p.gaveUpMark, why),
});

// The supervisor and the watchdog keep each other alive.
const keepWatchdog = setInterval(() => {
  if (!alive(readPid(p.watchdogPid)) && !tmuxHas(SESSIONS.watchdog)) {
    console.log(`${new Date().toISOString()} [supervisor] the watchdog is gone; starting it again`);
    tmuxStart(SESSIONS.watchdog, root, 'npm run -s watchdog', env);
  }
}, 60_000);

let signals = 0;
const onSignal = () => {
  if (++signals > 1) process.exit(130);
  console.log('\nstopping the factory and the CEO for good (Ctrl-C again to force)…');
  mark(p.stoppedMark, 'stopped by a signal (Ctrl-C, npm run down)');
  s.stop();
};
process.on('SIGINT', onSignal);
process.on('SIGTERM', onSignal);
const code = await s.done;
clearInterval(keepWatchdog);
process.exit(code);
