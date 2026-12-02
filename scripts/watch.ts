// npm run watch: the dashboard in the terminal. Reads the running factory's
// /api/status every 2 s. Keys: o = turn on/off (asks first), q = quit.
// `npm run watch -- --once` prints one frame and exits.
import { loadConfig, loadDotEnv } from '../src/config.js';
import type { Snapshot } from '../src/status.js';

loadDotEnv();
const config = loadConfig();
const base = `http://${config.dashboardHost === '0.0.0.0' ? '127.0.0.1' : config.dashboardHost}:${config.dashboardPort}`;
const once = process.argv.includes('--once') || !process.stdout.isTTY;

const color = (code: number) => (s: string) => (process.stdout.isTTY ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = color(1);
const dim = color(2);
const red = color(31);
const green = color(32);
const yellow = color(33);
const inverse = color(7);

const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h ? `${h}h ${m % 60}m` : m ? `${m}m ${s % 60}s` : `${s}s`;
};
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const STEPS = { issue: ['starting', 'coder', 'checks', 'validator', 'publishing'], pr: ['starting', 'reviewer', 'fixer', 'checks', 'publishing'] } as const;
const LABEL: Record<string, string> = { starting: 'Starting', coder: 'Coder', checks: 'Checks', validator: 'Validator', reviewer: 'Reviewer', fixer: 'Fixer', publishing: 'Pushing & PR' };

let confirming = false;
let message = '';

function frame(s: Snapshot | null, width: number, height: number): string {
  const cut = (t: string, n = width) => (t.length > n ? t.slice(0, n - 1) + '…' : t);
  const out: string[] = [];
  const heading = (t: string) => out.push('', bold(t.toUpperCase()));
  if (!s) {
    out.push(bold('Factory'), '', red(`The factory is not running (nothing at ${base}).`), dim("Start it: tmux new-session -d -s factory 'npm start'"));
    return out.join('\n');
  }
  const state = s.job ? yellow('● Working') : s.on ? green('● On, idle') : dim('● Off');
  out.push(`${bold('Factory')}  ${dim(s.repo)}  ${state}`);
  if (s.onlyIssues) out.push(dim(`Limited to ${s.onlyIssues.map((n) => `#${n}`).join(', ')} (ONLY_ISSUES)`));
  for (const b of s.blockers) out.push(red(`Cannot turn on: ${b}`));
  for (const w of s.warnings) out.push(yellow(cut(w)));

  heading('Now');
  const j = s.job;
  if (!j) out.push(dim(s.on ? 'Nothing to do. Looking again soon.' : 'The factory is off.'));
  else {
    out.push(cut(`${j.kind === 'issue' ? 'Issue' : 'PR'} #${j.number} ${j.title}`));
    const steps = STEPS[j.kind];
    const at = steps.indexOf(j.phase as never);
    out.push(steps.map((p, i) => (i === at ? inverse(` ${LABEL[p]} `) : i < at ? ` ${LABEL[p]} ` : dim(` ${LABEL[p]} `))).join(dim('›')));
    out.push(dim(`Round ${j.round || '–'} · this step ${dur(Date.now() - j.phaseStartedAt)} · total ${dur(Date.now() - j.startedAt)}`));
    if (j.runDir) out.push(dim(cut(`Log: ${j.runDir}`)));
    // The rest of the screen is for the live feed.
    const room = Math.max(3, height - 26);
    const lines = j.activity.slice(-room);
    if (lines.length === 0) out.push(dim(j.phase === 'checks' ? '  Running pnpm checks…' : '  Waiting for the agent…'));
    for (const a of lines) out.push(cut(`  ${dim(clock(a.at))} ${a.text}`, width + 9));
  }

  const list = (title: string, items: { number: number; title: string }[]) => {
    heading(title);
    if (items.length === 0) out.push(dim('None'));
    for (const i of items.slice(0, 4)) out.push(cut(`#${i.number} ${i.title}`));
    if (items.length > 4) out.push(dim(`…and ${items.length - 4} more`));
  };
  list('Ready to build', s.queue.ready);
  list('Waiting for answers', s.queue.waiting);
  list('PRs to review', s.queue.prsToReview);

  heading('Finished');
  if (s.finished.length === 0) out.push(dim('Nothing yet.'));
  for (const f of s.finished.slice(0, 4)) {
    const outcome = f.outcome.startsWith('error') ? red(f.outcome) : f.outcome;
    out.push(cut(`${f.kind === 'pr' ? 'PR ' : ''}#${f.number} ${f.title}`), `  ${outcome} ${dim(`· ${dur(f.durationMs)}${f.url ? ` · ${f.url}` : ''}`)}`);
  }

  heading('Events');
  for (const e of s.events.slice(-4).reverse()) out.push(cut(`${dim(clock(e.at))} ${e.text}`, width + 9));

  out.push('');
  if (confirming) out.push(bold(yellow(`Turn the factory ${s.on ? 'OFF' : 'ON'}? y/n`)));
  else out.push(dim(`o ${s.on ? 'turn off' : 'turn on'} · q quit`) + (message ? `  ${message}` : ''));
  return out.join('\n');
}

let last: Snapshot | null = null;

async function fetchStatus(): Promise<Snapshot | null> {
  try {
    const r = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(3000) });
    return (await r.json()) as Snapshot;
  } catch {
    return null;
  }
}

function draw() {
  const width = Math.max(40, process.stdout.columns ?? 100);
  const height = process.stdout.rows ?? 40;
  if (once) {
    console.log(frame(last, width, height));
    return;
  }
  process.stdout.write('\x1b[H\x1b[2J' + frame(last, width, height) + '\n');
}

async function toggle() {
  if (!last) return;
  const r = await fetch(`${base}/api/${last.on ? 'off' : 'on'}`, { method: 'POST', headers: { 'X-Factory': '1' } });
  last = (await r.json()) as Snapshot;
  message = r.status === 409 ? red('Blocked, see above.') : '';
}

async function main() {
  last = await fetchStatus();
  draw();
  if (once) return;

  process.stdout.write('\x1b[?25l'); // hide the cursor
  const quit = () => {
    process.stdout.write('\x1b[?25h\n');
    process.exit(0);
  };
  process.on('SIGINT', quit);
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', async (buf: Buffer) => {
    const k = buf.toString();
    if (k === 'q' || k === '\u0003') quit();
    if (confirming) {
      confirming = false;
      if (k === 'y' || k === 'Y') await toggle();
    } else if (k === 'o' || k === 'O') {
      confirming = true;
      message = '';
    }
    draw();
  });
  process.stdout.on('resize', draw);
  setInterval(async () => {
    last = await fetchStatus();
    draw();
  }, 2000);
}

void main();
