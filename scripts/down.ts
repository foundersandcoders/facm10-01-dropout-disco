// npm run down: stops the factory, the CEO and the watchdog, and keeps them stopped.
import { loadConfig, loadDotEnv } from '../src/config.js';
import { alive, mark, paths, readPid, SESSIONS, tmuxHas } from '../src/handsoff.js';
import { execFileSync } from 'node:child_process';

loadDotEnv();
const p = paths(loadConfig().workDir);
mark(p.stoppedMark, 'npm run down');
for (const [name, file] of [['watchdog', p.watchdogPid], ['supervisor', p.supervisorPid]] as const) {
  const pid = readPid(file);
  if (alive(pid)) {
    process.kill(pid!, 'SIGTERM');
    console.log(`${name}: stopping (pid ${pid})`);
  }
}
if (tmuxHas(SESSIONS.watchdog)) execFileSync('tmux', ['kill-session', '-t', SESSIONS.watchdog]);
console.log('Stopped. The current job is cut short. npm run up starts everything again.');
