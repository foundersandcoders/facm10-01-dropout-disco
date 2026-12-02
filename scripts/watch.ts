// npm run watch: the dashboard in the terminal. Reads the running factory's
// /api/status every 2 s. Keys: o = turn on/off (asks first), q = quit.
// `npm run watch -- --once` prints one frame and exits (also when not on a TTY).
import { loadConfig, loadDotEnv } from '../src/config.js';
import { ceoLines } from '../src/ceo/view.js';
import type { StatusResponse } from '../src/dashboard/server.js';

loadDotEnv();
const config = loadConfig();
const base = `http://${config.dashboardHost === '0.0.0.0' ? '127.0.0.1' : config.dashboardHost}:${config.dashboardPort}`;
const once = process.argv.includes('--once') || !process.stdout.isTTY;
const useColor = process.stdout.isTTY || process.argv.includes('--color');

// ---------- colour ----------
const sgr = (code: string) => (s: string) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const bold = sgr('1');
const dim = sgr('2');
const red = sgr('31');
const green = sgr('32');
const yellow = sgr('33');
const blue = sgr('34');
const magenta = sgr('35');
const cyan = sgr('36');
const inverse = sgr('7');
const ROLE_COLOR: Record<string, (s: string) => string> = { coder: cyan, validator: magenta, reviewer: blue, fixer: yellow, checks: green };
const roleColor = (r: string) => ROLE_COLOR[r] ?? ((s: string) => s);

// ---------- text helpers (ANSI-aware widths) ----------
const visible = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, '');
/** Shortens to `n` visible characters, keeping colour codes. */
const cut = (s: string, n: number) => {
  if (visible(s).length <= n) return s;
  let out = '';
  let seen = 0;
  for (let i = 0; i < s.length && seen < n - 1; ) {
    const esc = /^\x1b\[[0-9;]*m/.exec(s.slice(i));
    if (esc) {
      out += esc[0];
      i += esc[0].length;
    } else {
      out += s[i++];
      seen++;
    }
  }
  return out + '…' + (useColor ? '\x1b[0m' : '');
};
const pad = (s: string, n: number, right = false) => {
  const v = visible(s);
  if (v.length > n) return cut(s, n);
  const fill = ' '.repeat(n - v.length);
  return right ? fill + s : s + fill;
};
const dur = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  const m = Math.floor(s / 60);
  const h = Math.floor(m / 60);
  return h ? `${h}h${String(m % 60).padStart(2, '0')}m` : m ? `${m}m${String(s % 60).padStart(2, '0')}s` : `${s}s`;
};
const tokens = (n: number) => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(n % 1_000_000 ? 1 : 0)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n));
const clock = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const shortModel = (m: string | null) => (m ? m.replace(/^claude-/, '').replace(/-\d{8}$/, '') : '–');
const home = process.env['HOME'] ?? '';
const shortPath = (p: string) => (home && p.startsWith(home) ? '~' + p.slice(home.length) : p);

/** A context bar coloured by how full it is: green under 50%, yellow under 80%, red above. */
function contextBar(used: number | null, window: number, width = 10): string {
  if (used === null) return dim(pad('–', width + 12));
  const frac = Math.min(1, used / window);
  const filled = Math.round(frac * width);
  const paint = frac >= 0.8 ? red : frac >= 0.5 ? yellow : green;
  const pct = `${Math.round(frac * 100)}%`.padStart(4);
  return paint('█'.repeat(filled)) + dim('░'.repeat(width - filled)) + ' ' + paint(pct) + dim(` ${tokens(used)}/${tokens(window)}`);
}

const STEPS = { issue: ['starting', 'coder', 'checks', 'validator', 'publishing'], pr: ['starting', 'reviewer', 'fixer', 'checks', 'publishing'] } as const;
const LABEL: Record<string, string> = { starting: 'Starting', coder: 'Coder', checks: 'Checks', validator: 'Validator', reviewer: 'Reviewer', fixer: 'Fixer', publishing: 'Pushing & PR' };

function outcomeColor(o: string): (s: string) => string {
  if (o.startsWith('error')) return red;
  if (o.startsWith('PR ready') || o === 'reviewed') return green;
  if (o.startsWith('asked')) return cyan;
  if (o.startsWith('draft')) return yellow;
  return (s) => s;
}

let confirming = false;
let message = '';

function frame(s: StatusResponse | null, width: number, height: number): string {
  const out: string[] = [];
  const rule = (title: string, right = '') => {
    const used = visible(title).length + (right ? visible(right).length + 2 : 0) + 1;
    out.push('', bold(title) + (right ? '  ' + dim(right) : '') + ' ' + dim('─'.repeat(Math.max(0, width - used))));
  };
  if (!s) {
    out.push(bold('Factory'), '', red(`The factory is not running (nothing at ${base}).`), dim("Start it: tmux new-session -d -s factory 'npm run supervise'"));
    return out.join('\n');
  }

  // ---------- header ----------
  const running = s.agents.filter((a) => a.state === 'running').length;
  const state = s.job ? yellow('● WORKING') : s.on ? green('● ON · idle') : dim('● OFF');
  out.push(`${bold('FACTORY')}  ${dim(s.repo)}  ${state}  ${dim(`${running} agent${running === 1 ? '' : 's'} running · up ${dur(Date.now() - s.startedAt)}`)}`);
  if (s.job) {
    const what = s.job.kind === 'issue' ? `ISSUE #${s.job.number}` : `PR #${s.job.number}`;
    const step = LABEL[s.job.phase] ?? s.job.phase;
    out.push(inverse(yellow(` ${what} `)) + ' ' + bold(cut(s.job.title, width - what.length - step.length - 30)) + '  ' + roleColor(s.job.phase)(`${step}, round ${s.job.round || 1}`) + dim(` · ${dur(Date.now() - s.job.startedAt)}`));
    out.push(dim(s.job.url));
  }
  if (s.onlyIssues) out.push(cyan(`Only ${s.onlyIssues.map((n) => `#${n}`).join(', ')}`) + dim(' (ONLY_ISSUES)'));
  for (const b of s.blockers) out.push(red('✗ Cannot turn on: ') + b);
  for (const w of s.warnings) out.push(yellow('! ') + w);

  // ---------- the CEO ----------
  rule('CEO', 'reviews the pipeline; steps in only for big problems');
  for (const l of ceoLines(s.ceo, Date.now(), { green, yellow, red, dim, bold })) out.push(cut(l, width));

  // ---------- now ----------
  const j = s.job;
  rule('NOW');
  if (!j) out.push(dim(s.on ? 'Nothing to do. Looking again soon.' : 'The factory is off.'));
  else {
    out.push(bold(cut(`${j.kind === 'issue' ? 'Issue' : 'PR'} #${j.number}  ${j.title}`, width)));
    const steps = STEPS[j.kind];
    const at = steps.indexOf(j.phase as never);
    out.push(
      steps.map((p, i) => (i === at ? inverse(roleColor(p)(` ${LABEL[p]} `)) : i < at ? green(` ✓ ${LABEL[p]} `) : dim(` ${LABEL[p]} `))).join(dim('›')) +
        dim(`   round ${j.round || '–'} · step ${dur(Date.now() - j.phaseStartedAt)} · total ${dur(Date.now() - j.startedAt)}`),
    );
    if (j.runDir) out.push(dim(cut(`log ${shortPath(j.runDir)}`, width)));
  }

  // ---------- agents ----------
  rule('AGENTS', 'the factory’s Claude Code runs');
  const wide = width >= 120;
  const head = [pad('', 2), pad('AGENT', 10), pad('PID', 7, true), '  ', pad('PROJECT', 14), pad('MODEL', 12), pad('ELAPSED', 8, true), '  ', pad('CONTEXT', 27), pad('TURNS', 5, true), pad('TOOLS', 6, true), wide ? pad('COST', 7, true) : '', '  ', 'LAST'];
  if (s.agents.length === 0) out.push(dim('No agent has run yet.'));
  else {
    out.push(dim(head.join('')));
    const used = head.reduce((n, c) => n + visible(c).length, 0) - 4;
    for (const a of s.agents) {
      const dot = a.state === 'running' ? green('●') : a.state === 'failed' ? red('✗') : dim('✓');
      const row = [
        pad(dot, 2),
        pad(roleColor(a.role)(a.role), 10),
        pad(a.pid === null ? '–' : String(a.pid), 7, true),
        '  ',
        pad(a.project, 14),
        pad(dim(shortModel(a.model)), 12),
        pad(dur((a.endedAt ?? Date.now()) - a.startedAt), 8, true),
        '  ',
        pad(contextBar(a.turns > 0 ? a.contextTokens : null, a.contextWindow), 27),
        pad(String(a.turns), 5, true),
        pad(String(a.toolCalls), 6, true),
        wide ? pad(a.costUsd === null ? dim('–') : `$${a.costUsd.toFixed(2)}`, 7, true) : '',
        '  ',
        cut(a.state === 'running' ? a.lastTool : dim(a.lastTool), Math.max(10, width - used)),
      ];
      out.push(a.state === 'running' ? row.join('') : row.map((c) => (c.includes('\x1b') ? c : dim(c))).join(''));
    }
  }

  // ---------- live feed ----------
  if (j) {
    const fixed = 34 + Math.min(s.agents.length, 12) + Math.min(s.box.length, 6);
    const room = Math.max(3, height - fixed);
    rule('LIVE', j.phase === 'checks' ? 'pnpm checks' : `${LABEL[j.phase] ?? j.phase} activity`);
    const lines = j.activity.slice(-room);
    if (lines.length === 0) out.push(dim(j.phase === 'checks' ? 'Running pnpm install, check and test:e2e…' : 'Waiting for the agent…'));
    for (const a of lines) {
      const t = a.text.startsWith('$ ') ? green(a.text) : a.text.startsWith('Edit ') || a.text.startsWith('Write ') ? yellow(a.text) : a.text.startsWith('Browser') ? magenta(a.text) : a.text.startsWith('“') ? cyan(a.text) : a.text.startsWith('Agent failed') ? red(a.text) : a.text;
      out.push(cut(`${dim(clock(a.at))} ${t}`, width));
    }
  }

  // ---------- queue ----------
  rule('QUEUE');
  const q = (label: string, color: (s: string) => string, items: { number: number; title: string }[]) =>
    out.push(pad(color(label), 22) + (items.length ? cut(items.map((i) => `#${i.number} ${i.title}`).join(dim('  ·  ')), width - 22) : dim('none')));
  q(`Ready ${s.queue.ready.length}`, green, s.queue.ready);
  q(`Waiting ${s.queue.waiting.length}`, cyan, s.queue.waiting);
  q(`PRs to review ${s.queue.prsToReview.length}`, blue, s.queue.prsToReview);

  // ---------- finished ----------
  rule('FINISHED');
  if (s.finished.length === 0) out.push(dim('Nothing yet.'));
  for (const f of s.finished.slice(0, 4)) {
    out.push(cut(`${pad(dim(clock(f.at)), 12)}${pad(`${f.kind === 'pr' ? 'PR ' : ''}#${f.number}`, 8)}${outcomeColor(f.outcome)(f.outcome)} ${dim(`· ${dur(f.durationMs)} · ${f.title}${f.url ? ` · ${f.url}` : ''}`)}`, width));
  }

  // ---------- the box ----------
  rule('THIS BOX', 'every other Claude Code session in the container');
  if (s.box.length === 0) out.push(dim('None.'));
  else {
    out.push(dim(pad('', 2) + pad('PID', 7, true) + '  ' + pad('SESSION', 22) + pad('PROJECT', 26) + pad('MODEL', 12) + pad('ELAPSED', 8, true) + '  ' + pad('ACTIVE', 9) + 'CONTEXT'));
    for (const b of s.box.slice(0, 6)) {
      const idleMs = b.lastActiveAt === null ? null : Date.now() - b.lastActiveAt;
      const active = idleMs === null ? dim('?') : idleMs < 60_000 ? green('now') : idleMs < 15 * 60_000 ? yellow(`${dur(idleMs)} ago`) : dim(`${dur(idleMs)} ago`);
      const dot = idleMs !== null && idleMs < 60_000 ? green('●') : dim('○');
      out.push(pad(dot, 2) + pad(String(b.pid), 7, true) + '  ' + pad(b.name ?? dim('–'), 22) + pad(shortPath(b.cwd), 26) + pad(dim(shortModel(b.model)), 12) + pad(dur(b.elapsedMs), 8, true) + '  ' + pad(active, 9) + contextBar(b.contextTokens, b.contextWindow));
    }
    if (s.box.length > 6) out.push(dim(`…and ${s.box.length - 6} more`));
  }

  // ---------- events ----------
  rule('EVENTS');
  for (const e of s.events.slice(-3).reverse()) {
    const t = /crash|error|fail/i.test(e.text) ? red(e.text) : /Turned on/.test(e.text) ? green(e.text) : e.text;
    out.push(cut(`${dim(clock(e.at))} ${t}`, width));
  }

  out.push('');
  if (confirming) out.push(bold(yellow(`Turn the factory ${s.on ? 'OFF' : 'ON'}? y/n`)));
  else out.push(dim(`o ${s.on ? 'turn off' : 'turn on'} · q quit`) + (message ? `  ${message}` : ''));
  return out.join('\n');
}

// ---------- loop ----------
let last: StatusResponse | null = null;

async function fetchStatus(): Promise<StatusResponse | null> {
  try {
    const r = await fetch(`${base}/api/status`, { signal: AbortSignal.timeout(3000) });
    return (await r.json()) as StatusResponse;
  } catch {
    return null;
  }
}

function draw() {
  const width = Math.max(60, process.stdout.columns ?? 120);
  const height = process.stdout.rows ?? 50;
  const text = frame(last, width, height);
  if (once) console.log(text);
  else process.stdout.write('\x1b[H\x1b[2J' + text + '\n');
}

async function toggle() {
  if (!last) return;
  const r = await fetch(`${base}/api/${last.on ? 'off' : 'on'}`, { method: 'POST', headers: { 'X-Factory': '1' } });
  last = (await r.json()) as StatusResponse;
  message = r.status === 409 ? red('Blocked, see above.') : '';
}

async function main() {
  last = await fetchStatus();
  draw();
  if (once) return;

  process.stdout.write('\x1b[?25l');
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
