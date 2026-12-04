// The dashboard page. Plain HTML and JS, no build step; it polls /api/status every 2 s.
export const DASHBOARD_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Factory</title>
<style>
:root {
  --bg: #f6f5f2; --panel: #ffffff; --ink: #1c1b19; --muted: #6b6862; --line: #e4e1da;
  --accent: #2f6f4f; --accent-soft: #e3efe8; --warn: #9a5b00; --warn-soft: #f7ecd9;
  --bad: #a3322b; --bad-soft: #f6e1df; --mono: ui-monospace, SFMono-Regular, Menlo, monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141412; --panel: #1d1c1a; --ink: #ecebe7; --muted: #9a978f; --line: #2e2d2a;
    --accent: #6cc196; --accent-soft: #1f3529; --warn: #e0a64a; --warn-soft: #3a2d17;
    --bad: #e7776e; --bad-soft: #3c1f1c;
  }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--ink); font: 15px/1.45 system-ui, -apple-system, Segoe UI, sans-serif; }
a { color: inherit; }
main { max-width: 1100px; margin: 0 auto; padding: 20px 16px 48px; display: grid; gap: 16px; }
header { display: flex; align-items: center; gap: 16px; flex-wrap: wrap; }
h1 { font-size: 20px; margin: 0; letter-spacing: -0.01em; }
h2 { font-size: 13px; text-transform: uppercase; letter-spacing: .06em; color: var(--muted); margin: 0 0 10px; font-weight: 600; }
.repo { color: var(--muted); font-family: var(--mono); font-size: 13px; }
.spacer { flex: 1; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 10px; padding: 16px; min-width: 0; }
.pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 13px; font-weight: 600; }
.pill::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: currentColor; }
.pill.on { color: var(--accent); background: var(--accent-soft); }
.pill.busy { color: var(--warn); background: var(--warn-soft); }
.pill.off { color: var(--muted); background: var(--line); }
button.switch { font: inherit; font-weight: 600; border: 0; border-radius: 8px; padding: 9px 18px; cursor: pointer; color: #fff; background: var(--accent); }
button.switch.stop { background: var(--bad); }
button.switch:disabled { opacity: .5; cursor: default; }
.note { font-size: 13px; color: var(--muted); }
.job-title { font-size: 17px; font-weight: 600; margin: 2px 0 12px; }
.steps { display: flex; gap: 6px; flex-wrap: wrap; margin-bottom: 12px; }
.step { padding: 5px 10px; border-radius: 6px; font-size: 13px; border: 1px solid var(--line); color: var(--muted); }
.step.done { color: var(--ink); }
.step.now { background: var(--warn-soft); color: var(--warn); border-color: transparent; font-weight: 600; }
.meta { display: flex; gap: 18px; flex-wrap: wrap; font-size: 13px; color: var(--muted); margin-bottom: 10px; }
.meta b { color: var(--ink); font-weight: 600; }
.feed { font-family: var(--mono); font-size: 12.5px; background: var(--bg); border: 1px solid var(--line); border-radius: 8px; padding: 10px; max-height: 320px; overflow: auto; }
.feed div { padding: 2px 0; white-space: pre-wrap; word-break: break-word; }
.feed time, .events time { color: var(--muted); margin-right: 8px; }
.empty { color: var(--muted); font-size: 14px; }
.cols { display: grid; gap: 16px; grid-template-columns: repeat(3, minmax(0, 1fr)); }
@media (max-width: 800px) { .cols { grid-template-columns: 1fr; } }
ul.items { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
ul.items li { font-size: 14px; }
ul.items .n { font-family: var(--mono); color: var(--muted); margin-right: 6px; }
table { width: 100%; border-collapse: collapse; font-size: 14px; }
td { padding: 7px 6px; border-top: 1px solid var(--line); vertical-align: top; }
td.n { font-family: var(--mono); color: var(--muted); white-space: nowrap; }
td.when { color: var(--muted); white-space: nowrap; text-align: right; }
.events { font-size: 13px; max-height: 240px; overflow: auto; }
.events div { padding: 2px 0; }
.err { color: var(--bad); }
.scroll { overflow-x: auto; }
.current { display: flex; gap: 12px; align-items: baseline; flex-wrap: wrap; background: var(--warn-soft); border-radius: 10px; padding: 12px 16px; }
.current .tag { font-weight: 700; color: var(--warn); font-family: var(--mono); }
.current a { font-size: 17px; font-weight: 600; }
.current .step { border: 0; padding: 0; }
table.agents td, table.agents th { padding: 6px 8px; white-space: nowrap; font-size: 13px; text-align: left; }
table.agents th { color: var(--muted); font-weight: 600; font-size: 12px; border-top: 0; }
table.agents td.num { text-align: right; font-variant-numeric: tabular-nums; font-family: var(--mono); }
table.agents tr.ended td { color: var(--muted); }
.role { font-weight: 600; }
.role.coder { color: #1f8a9a; } .role.validator { color: #8a4fc4; } .role.reviewer { color: #2f6fd0; } .role.fixer { color: var(--warn); }
.bar { display: inline-block; width: 90px; height: 8px; border-radius: 4px; background: var(--line); vertical-align: middle; margin-right: 8px; overflow: hidden; }
.bar i { display: block; height: 100%; }
.dot { display: inline-block; width: 8px; height: 8px; border-radius: 50%; }
.alert { border-radius: 8px; padding: 10px 14px; font-size: 14px; margin-top: 8px; }
.alert.block { background: var(--bad-soft); color: var(--bad); }
.alert.warn { background: var(--warn-soft); color: var(--warn); }
.pill.healthy { color: var(--accent); background: var(--accent-soft); }
.pill.watch { color: var(--warn); background: var(--warn-soft); }
.pill.intervene { color: var(--bad); background: var(--bad-soft); }
.ceo-head { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-bottom: 6px; }
.ceo-line { font-size: 14px; margin-top: 6px; }
.ceo-line code { font-family: var(--mono); font-size: 13px; }
</style>
</head>
<body>
<main>
  <header>
    <h1>Factory</h1>
    <span class="repo" id="repo"></span>
    <span class="pill off" id="state">…</span>
    <span class="spacer"></span>
    <button class="switch" id="switch" disabled>…</button>
  </header>
  <div id="current"></div>
  <div class="note" id="scope"></div>
  <div id="alerts"></div>

  <section class="panel" id="ceo-panel">
    <h2>CEO</h2>
    <div id="ceo"><div class="empty">Loading…</div></div>
  </section>

  <section class="panel">
    <h2>Now</h2>
    <div id="job"><div class="empty">Loading…</div></div>
  </section>

  <section class="panel">
    <h2>Agents</h2>
    <div class="scroll" id="agents"></div>
  </section>

  <section class="cols">
    <div class="panel"><h2>Ready to build</h2><ul class="items" id="ready"></ul></div>
    <div class="panel"><h2>Waiting for answers</h2><ul class="items" id="waiting"></ul></div>
    <div class="panel"><h2>PRs to review</h2><ul class="items" id="prs"></ul></div>
  </section>

  <section class="panel">
    <h2>Finished</h2>
    <div id="finished"></div>
  </section>

  <section class="panel">
    <h2>This box: other Claude Code sessions</h2>
    <div class="scroll" id="box"></div>
  </section>

  <section class="panel">
    <h2>Events</h2>
    <div class="events" id="events"></div>
  </section>
</main>
<script>
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const time = (t) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
const dur = (ms) => { const s = Math.max(0, Math.round(ms / 1000)); const m = Math.floor(s / 60); const h = Math.floor(m / 60);
  return h ? h + 'h ' + (m % 60) + 'm' : m ? m + 'm ' + (s % 60) + 's' : s + 's'; };
const ago = (t) => dur(Date.now() - t) + ' ago';
const tok = (n) => n >= 1e6 ? (n / 1e6).toFixed(n % 1e6 ? 1 : 0) + 'M' : n >= 1000 ? Math.round(n / 1000) + 'k' : String(n);
const STEPS = { issue: ['starting', 'coder', 'checks', 'validator', 'publishing'], pr: ['starting', 'reviewer', 'fixer', 'checks', 'publishing'] };
const LABEL = { starting: 'Starting', coder: 'Coder', checks: 'Checks', validator: 'Validator', reviewer: 'Reviewer', fixer: 'Fixer', publishing: 'Pushing & PR' };
let last = null;

function items(el, list, empty) {
  el.innerHTML = list.length ? list.map((i) => '<li><span class="n">#' + i.number + '</span><a href="' + esc(i.url) + '" target="_blank" rel="noreferrer">' + esc(i.title) + '</a></li>').join('') : '<li class="empty">' + empty + '</li>';
}

function render(s) {
  last = s;
  $('repo').textContent = s.repo;
  const cj = s.job;
  $('current').innerHTML = cj
    ? '<div class="current"><span class="tag">' + (cj.kind === 'issue' ? 'ISSUE' : 'PR') + ' #' + cj.number + '</span><a href="' + esc(cj.url) + '" target="_blank" rel="noreferrer">' + esc(cj.title) + '</a><span class="note">' + LABEL[cj.phase] + ', round ' + (cj.round || 1) + ' · ' + dur(Date.now() - cj.startedAt) + '</span></div>'
    : '';
  document.title = cj ? (cj.kind === 'issue' ? '#' : 'PR #') + cj.number + ' · Factory' : 'Factory';
  const busy = !!s.job;
  const st = $('state');
  st.className = 'pill ' + (busy ? 'busy' : s.on ? 'on' : 'off');
  st.textContent = busy ? 'Working' : s.on ? 'On, idle' : 'Off';
  $('alerts').innerHTML = s.blockers.map((b) => '<div class="alert block"><b>Cannot turn on:</b> ' + esc(b) + '</div>').join('')
    + s.warnings.map((w) => '<div class="alert warn">' + esc(w) + '</div>').join('');
  const sw = $('switch');
  sw.disabled = !s.on && s.blockers.length > 0;
  sw.textContent = s.on ? 'Turn off' : 'Turn on';
  sw.className = 'switch' + (s.on ? ' stop' : '');
  $('scope').textContent = (s.onlyIssues ? 'Limited to issue' + (s.onlyIssues.length > 1 ? 's ' : ' ') + s.onlyIssues.map((n) => '#' + n).join(', ') + ' (ONLY_ISSUES). ' : '')
    + (s.on ? '' : 'Off: nothing new starts. ') + (busy && !s.on ? 'The current job finishes first.' : '')
    + (s.queue.checkedAt ? ' Queue checked ' + ago(s.queue.checkedAt) + '.' : '');

  const j = s.job;
  if (!j) {
    $('job').innerHTML = '<div class="empty">' + (s.on ? 'Nothing to do. Looking again soon.' : 'The factory is off.') + '</div>';
  } else {
    const steps = STEPS[j.kind];
    const at = steps.indexOf(j.phase);
    $('job').innerHTML =
      '<div class="note">' + (j.kind === 'issue' ? 'Building issue' : 'Reviewing PR') + '</div>' +
      '<div class="job-title"><a href="' + esc(j.url) + '" target="_blank" rel="noreferrer">#' + j.number + ' ' + esc(j.title) + '</a></div>' +
      '<div class="steps">' + steps.map((p, i) => '<span class="step ' + (i < at ? 'done' : i === at ? 'now' : '') + '">' + LABEL[p] + '</span>').join('') + '</div>' +
      '<div class="meta"><span>Round <b>' + (j.round || '–') + '</b></span><span>In this step <b>' + dur(Date.now() - j.phaseStartedAt) + '</b></span><span>Total <b>' + dur(Date.now() - j.startedAt) + '</b></span>' +
      (j.runDir ? '<span>Log <b>' + esc(j.runDir) + '</b></span>' : '') + '</div>' +
      '<div class="feed" id="feed">' + (j.activity.length ? j.activity.map((a) => '<div><time>' + time(a.at) + '</time>' + esc(a.text) + '</div>').join('') : '<div class="empty">' + (j.phase === 'checks' ? 'Running pnpm checks…' : 'Waiting for the agent…') + '</div>') + '</div>';
    const feed = $('feed');
    feed.scrollTop = feed.scrollHeight;
  }

  items($('ready'), s.queue.ready, 'None');
  items($('waiting'), s.queue.waiting, 'None');
  items($('prs'), s.queue.prsToReview, 'None');

  $('finished').innerHTML = s.finished.length
    ? '<table>' + s.finished.map((f) => '<tr><td class="n">' + (f.kind === 'pr' ? 'PR ' : '') + '#' + f.number + '</td><td>' + esc(f.title) + '<div class="note' + (f.outcome.startsWith('error') ? ' err' : '') + '">' + esc(f.outcome) + ' · ' + dur(f.durationMs) + '</div></td><td class="when">' + (f.url ? '<a href="' + esc(f.url) + '" target="_blank" rel="noreferrer">open</a><br>' : '') + ago(f.at) + '</td></tr>').join('') + '</table>'
    : '<div class="empty">Nothing yet.</div>';

  const bar = (used, win) => {
    if (used == null) return '<span class="note">–</span>';
    const f = Math.min(1, used / win);
    const c = f >= 0.8 ? 'var(--bad)' : f >= 0.5 ? 'var(--warn)' : 'var(--accent)';
    return '<span class="bar"><i style="width:' + Math.round(f * 100) + '%;background:' + c + '"></i></span>' + Math.round(f * 100) + '% <span class="note">' + tok(used) + '/' + tok(win) + '</span>';
  };
  const model = (m) => m ? esc(m.replace(/^claude-/, '')) : '–';
  $('agents').innerHTML = s.agents.length
    ? '<table class="agents"><tr><th></th><th>Agent</th><th>PID</th><th>Project</th><th>Model</th><th>Elapsed</th><th>Context</th><th>Turns</th><th>Tools</th><th>Cost</th><th>Last</th></tr>' +
      s.agents.map((a) => '<tr class="' + (a.state === 'running' ? '' : 'ended') + '"><td>' + (a.state === 'running' ? '<span class="dot" style="background:var(--accent)"></span>' : a.state === 'failed' ? '<span class="err">✗</span>' : '✓') +
        '</td><td><span class="role ' + a.role + '">' + a.role + '</span></td><td class="num">' + (a.pid ?? '–') + '</td><td>' + esc(a.project) + '</td><td>' + model(a.model) +
        '</td><td class="num">' + dur((a.endedAt ?? Date.now()) - a.startedAt) + '</td><td>' + bar(a.turns ? a.contextTokens : null, a.contextWindow) + '</td><td class="num">' + a.turns +
        '</td><td class="num">' + a.toolCalls + '</td><td class="num">' + (a.costUsd == null ? '–' : '$' + a.costUsd.toFixed(2)) + '</td><td>' + esc(a.lastTool) + '</td></tr>').join('') + '</table>'
    : '<div class="empty">No agent has run yet.</div>';
  $('box').innerHTML = s.box.length
    ? '<table class="agents"><tr><th></th><th>PID</th><th>Session</th><th>Project</th><th>Model</th><th>Elapsed</th><th>Active</th><th>Context</th></tr>' +
      s.box.map((b) => { const idle = b.lastActiveAt == null ? null : Date.now() - b.lastActiveAt;
        return '<tr><td><span class="dot" style="background:' + (idle != null && idle < 60000 ? 'var(--accent)' : 'var(--line)') + '"></span></td><td class="num">' + b.pid + '</td><td>' + esc(b.cwd) + '</td><td>' + model(b.model) +
          '</td><td class="num">' + dur(b.elapsedMs) + '</td><td>' + (idle == null ? '?' : idle < 60000 ? 'now' : dur(idle) + ' ago') + '</td><td>' + bar(b.contextTokens, b.contextWindow) + '</td></tr>'; }).join('') + '</table>'
    : '<div class="empty">None.</div>';

  renderCeo(s.ceo);

  $('events').innerHTML = s.events.length ? s.events.slice().reverse().map((e) => '<div><time>' + time(e.at) + '</time>' + esc(e.text) + '</div>').join('') : '<div class="empty">No events yet.</div>';
}

const OUTCOME = { committed: 'committed', 'reverted-checks': 'reverted (checks failed)', 'reverted-forbidden': 'reverted (forbidden file)', 'held-sensitive': 'held for a person (safety lines)',
  'held-rate-limit': 'held (one change per hour)', 'held-observe': 'proposed only', 'reverted-unasked': 'reverted (not asked for)', 'no-files': 'no files changed' };
function renderCeo(c) {
  const el = $('ceo');
  if (!c) { el.innerHTML = '<div class="empty">The CEO has not looked yet. Start it with the factory: <code>npm run supervise</code> (or <code>npm run ceo</code> on its own).</div>'; return; }
  const v = c.verdict || 'none';
  let h = '<div class="ceo-head"><span class="pill ' + esc(v) + (c.verdict ? '' : ' off') + '">' + esc(c.verdict ? c.verdict[0].toUpperCase() + c.verdict.slice(1) : 'No verdict') + '</span>'
    + '<span class="note">' + (c.lastLookAt ? 'last look ' + ago(c.lastLookAt) : 'no look yet') + (c.lastCheckAt ? ' · checked ' + ago(c.lastCheckAt) : '') + '</span>'
    + (c.majors ? '<span class="err">' + c.majors + ' major</span>' : '') + '</div>';
  if (c.summary) h += '<div>' + esc(c.summary) + '</div>';
  if (c.restartPending) h += '<div class="alert warn">Restart pending, when the factory is idle: ' + esc(c.restartPending.reason) + (c.restartPending.commit ? ' <code>' + esc(c.restartPending.commit.slice(0, 7)) + '</code>' : '') + '</div>';
  if (c.lastChange) h += '<div class="ceo-line"><span class="note">Last change ' + ago(c.lastChange.at) + ':</span> <b' + (c.lastChange.outcome === 'committed' ? '' : ' style="color:var(--warn)"') + '>' + esc(OUTCOME[c.lastChange.outcome] || c.lastChange.outcome) + '</b>'
    + (c.lastChange.commit ? ' <code>' + esc(c.lastChange.commit.slice(0, 7)) + '</code>' : '') + ' ' + esc(c.lastChange.problem) + '</div>';
  if (c.switchedOff) h += '<div class="alert block">Switched the factory off ' + ago(c.switchedOff.at) + ': ' + esc(c.switchedOff.reason) + '</div>';
  if (c.lastError) h += '<div class="ceo-line err">Last look failed: ' + esc(c.lastError) + '</div>';
  el.innerHTML = h;
}

async function poll() {
  try {
    const r = await fetch('/api/status', { cache: 'no-store' });
    render(await r.json());
  } catch {
    $('state').className = 'pill off';
    $('state').textContent = 'Factory not running';
  }
}

$('switch').addEventListener('click', async () => {
  if (!last) return;
  if (!last.on && !confirm('Turn the factory on? It starts on the next job in the queue.')) return;
  $('switch').disabled = true;
  const r = await fetch(last.on ? '/api/off' : '/api/on', { method: 'POST', headers: { 'X-Factory': '1' } });
  render(await r.json());
});

poll();
setInterval(poll, 2000);
</script>
</body>
</html>
`;
