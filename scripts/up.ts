// npm run up: starts everything and keeps it running. Safe to run any time, from any shell
// once the agent token has been saved (the first time, run it from a shell where `claude -p` works).
import { join } from 'node:path';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { alive, clearMark, paths, readPid, SESSIONS, syncAgentToken, tmuxHas, tmuxStart } from '../src/handsoff.js';

loadDotEnv();
const config = loadConfig();
const p = paths(config.workDir);
const root = join(import.meta.dirname, '..');
const env = syncAgentToken(p, process.env);
if (!env['CLAUDE_CODE_OAUTH_TOKEN'] && !env['CODER_CLAUDE_CODE_OAUTH_TOKEN'] && !env['CODER_ANTHROPIC_API_KEY']) {
  console.error('No agent token in this shell and none saved yet. Run `npm run up` once from a shell where `claude -p` works.');
  process.exit(1);
}
clearMark(p.stoppedMark);
clearMark(p.gaveUpMark);
// A factory started some other way (no supervisor pid) gets replaced, but never mid-job.
async function busy(): Promise<string | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${config.dashboardPort}/api/status`, { signal: AbortSignal.timeout(3000) });
    const s = (await r.json()) as { job: { kind: string; number: number; phase: string } | null };
    return s.job ? `${s.job.kind === 'pr' ? 'PR ' : 'issue '}#${s.job.number} (${s.job.phase})` : null;
  } catch {
    return null;
  }
}
if (alive(readPid(p.supervisorPid))) console.log('factory + CEO: already running (tmux session "factory")');
else if (tmuxHas(SESSIONS.factory) && !process.argv.includes('--now') && (await busy())) {
  console.log(`A factory is running without the hands-off supervisor and is busy on ${await busy()}.`);
  console.log('Run `npm run up` again when it is idle (or `npm run up -- --now` to cut the job short).');
  process.exit(2);
} else {
  tmuxStart(SESSIONS.factory, root, 'npm run -s supervise', env);
  console.log('factory + CEO: started (tmux session "factory")');
}
if (alive(readPid(p.watchdogPid)) || tmuxHas(SESSIONS.watchdog)) console.log('watchdog: already running (tmux session "factory-watchdog")');
else {
  tmuxStart(SESSIONS.watchdog, root, 'npm run -s watchdog', env);
  console.log('watchdog: started (tmux session "factory-watchdog")');
}
console.log('Watch it: npm run watch');
