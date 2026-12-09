// npm run watchdog: every minute, makes sure the supervisor (factory + CEO) is running,
// and starts it in tmux session "factory" if not. Leaves it alone after a deliberate stop
// (npm run down) or a crash loop (the supervisor gave up). Started by `npm run up`.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { alive, paths, readPid, SESSIONS, syncAgentToken, tmuxStart, watchdogDecision, writePid } from '../src/handsoff.js';

loadDotEnv();
const config = loadConfig();
const p = paths(config.workDir);
const root = join(import.meta.dirname, '..');
const say = (m: string) => console.log(`${new Date().toISOString()} [watchdog] ${m}`);
writePid(p.watchdogPid);

let lastNote = '';
function check() {
  const decision = watchdogDecision({ supervisorAlive: alive(readPid(p.supervisorPid)), stopped: existsSync(p.stoppedMark), gaveUp: existsSync(p.gaveUpMark) });
  if (decision === 'start') {
    say('the supervisor is not running; starting it');
    tmuxStart(SESSIONS.factory, root, 'npm run -s supervise', syncAgentToken(p, process.env));
  } else if (decision !== 'ok' && decision !== lastNote) {
    say(decision === 'leave-stopped' ? 'stopped on purpose; leaving it (npm run up starts it)' : 'the supervisor gave up after a crash loop; leaving it (see the gave-up file; npm run up starts it)');
  }
  lastNote = decision;
}
check();
setInterval(check, 60_000);
