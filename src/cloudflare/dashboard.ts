/**
 * Single-page dashboard served by the Worker. Plain HTML + JS, no build step, no external assets.
 * Token names come from anonymous token creators, so everything is rendered with textContent (never innerHTML).
 */
export const DASHBOARD_HTML = /* html */ `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>trencher</title>
<style>
  :root {
    --page: #f9f9f9; --surface: #ffffff; --ink: #191919; --ink-2: #666666; --grid: #e7e7e7; --line: #c2c2c2;
    --ring: rgba(11,11,11,0.10); --good: #006c10; --bad: #dc3c3d; --warn-bg: #fff4d6; --accent: #257de0;
    color-scheme: light dark;
  }
  @media (prefers-color-scheme: dark) {
    :root { --page: #0b0b0b; --surface: #191919; --ink: #efefef; --ink-2: #9c9c9c; --grid: #303030; --line: #474747;
      --ring: rgba(255,255,255,0.10); --good: #53c556; --bad: #f06a6a; --warn-bg: #3a2f10; --accent: #338ced; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--page); color: var(--ink); font: 14px/1.45 system-ui, -apple-system, "Segoe UI", sans-serif; }
  header { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; padding: 14px 20px; border-bottom: 1px solid var(--grid); background: var(--surface); position: sticky; top: 0; z-index: 1; }
  header h1 { font-size: 16px; margin: 0 12px 0 0; }
  .pill { padding: 2px 10px; border-radius: 999px; border: 1px solid var(--ring); font-size: 12px; color: var(--ink-2); }
  .pill.live { color: #fff; background: var(--bad); border-color: var(--bad); }
  main { padding: 20px; display: grid; gap: 20px; max-width: 1400px; margin: 0 auto; }
  .tiles { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
  .tile, section { background: var(--surface); border: 1px solid var(--ring); border-radius: 8px; padding: 14px 16px; }
  .tile .label { color: var(--ink-2); font-size: 12px; }
  .tile .value { font-size: 22px; font-weight: 600; margin-top: 2px; font-variant-numeric: tabular-nums; }
  .tile .sub { color: var(--ink-2); font-size: 12px; }
  section h2 { font-size: 14px; margin: 0 0 10px; }
  section .hint { color: var(--ink-2); font-size: 12px; margin: -6px 0 10px; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(420px, 1fr)); gap: 20px; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
  th, td { text-align: left; padding: 6px 8px; border-bottom: 1px solid var(--grid); white-space: nowrap; }
  th { color: var(--ink-2); font-weight: 500; font-size: 12px; }
  td.num, th.num { text-align: right; }
  td.wrap { white-space: normal; }
  .scroll { overflow-x: auto; }
  .good { color: var(--good); } .bad { color: var(--bad); } .muted { color: var(--ink-2); }
  .banner { background: var(--warn-bg); border: 1px solid var(--ring); border-radius: 8px; padding: 10px 14px; }
  .banner ol { margin: 6px 0 0; padding-left: 20px; } #setup { margin-bottom: 14px; }
  button { font: inherit; padding: 5px 12px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); cursor: pointer; }
  button:hover { border-color: var(--ink-2); }
  button.danger { border-color: var(--bad); color: var(--bad); }
  input { font: inherit; padding: 5px 8px; border-radius: 6px; border: 1px solid var(--line); background: var(--surface); color: var(--ink); width: 280px; }
  .logs { font: 12px/1.5 ui-monospace, SFMono-Regular, Menlo, monospace; max-height: 340px; overflow: auto; white-space: pre-wrap; }
  .logs .warn { color: var(--bad); }
  #login { max-width: 460px; margin: 80px auto; }
  a { color: var(--accent); }
  .spacer { flex: 1; }
</style>
</head>
<body>
<div id="login" hidden>
  <section>
    <h2>trencher dashboard</h2>
    <div id="setup" class="banner" hidden>
      <strong>One setup step left.</strong> The dashboard password isn't set yet, so the API is locked.
      <ol>
        <li>In the Cloudflare dashboard open <em>Workers &amp; Pages</em> &rarr; <em>trencher</em> &rarr; <em>Settings</em> &rarr; <em>Variables and Secrets</em>.</li>
        <li>Add a variable of type <strong>Secret</strong> named <code>DASHBOARD_TOKEN</code> with 16 or more random characters, and deploy.</li>
        <li>Reload this page and enter that value below.</li>
      </ol>
    </div>
    <p class="hint">Enter your DASHBOARD_TOKEN. It is kept in this browser's local storage.</p>
    <form id="loginForm"><input id="token" type="password" autocomplete="current-password" placeholder="dashboard token"> <button>Open</button></form>
    <p id="loginErr" class="bad"></p>
  </section>
</div>
<div id="app" hidden>
  <header>
    <h1>trencher</h1>
    <span id="mode" class="pill"></span>
    <span id="strategy" class="pill"></span>
    <span id="gate" class="pill"></span>
    <span class="spacer"></span>
    <span id="updated" class="muted"></span>
    <button data-action="pause">Pause entries</button>
    <button data-action="resume">Resume</button>
    <button data-action="kill" class="danger">Kill: sell everything</button>
    <button data-action="reset">Reset</button>
    <button id="logout">Sign out</button>
  </header>
  <main>
    <div id="banner" class="banner" hidden></div>
    <div class="tiles" id="tiles"></div>
    <section><h2>Open positions</h2><div class="scroll"><table id="positions"></table></div></section>
    <div class="grid2">
      <section><h2>Closed trades</h2><div class="scroll"><table id="trades"></table></div></section>
      <section><h2>Performance (30 days)</h2><div id="perf"></div></section>
    </div>
    <section><h2>Go-live readiness <span id="readyPill" class="pill"></span></h2><p class="hint">Advisory checklist from the last 30 days of the journal. Don't fund a live wallet until every row passes, then start at the smallest size.</p><div class="scroll"><table id="readiness"></table></div></section>
    <div class="grid2">
      <section><h2>Shadow outcomes</h2><p class="hint">What every screened token did afterwards, traded or not. "Rugged" = pool pulled or -90%.</p><div class="scroll"><table id="shadow"></table></div></section>
      <section><h2>Filter quality</h2><p class="hint">For tokens each hard filter rejected: share that later rugged (good) vs. went 2x anyway (cost).</p><div class="scroll"><table id="filters"></table></div></section>
    </div>
    <div class="grid2">
      <section><h2>Recent decisions</h2><div class="scroll"><table id="decisions"></table></div></section>
      <section><h2>Discovery</h2><div class="scroll"><table id="sources"></table></div></section>
    </div>
    <section><h2>Log</h2><div id="logs" class="logs"></div></section>
  </main>
</div>
<script>
(() => {
  const $ = (id) => document.getElementById(id);
  let token = localStorage.getItem('trencher.token') || '';

  function el(tag, props, ...kids) {
    const n = document.createElement(tag);
    if (props) for (const [k, v] of Object.entries(props)) {
      if (k === 'class') n.className = v; else if (k.startsWith('on')) n.addEventListener(k.slice(2), v); else n.setAttribute(k, v);
    }
    for (const k of kids) n.append(k instanceof Node ? k : document.createTextNode(k == null ? '' : String(k)));
    return n;
  }
  const fmt = (x, d = 4) => (x == null || !isFinite(x) ? '-' : Number(x).toFixed(d));
  const signed = (x, d = 4, unit = '') => {
    if (x == null || !isFinite(x)) return el('span', { class: 'muted' }, '-');
    const s = (x > 0 ? '+' : x < 0 ? '\\u2212' : '') + Math.abs(x).toFixed(d) + unit;
    return el('span', { class: x > 0 ? 'good' : x < 0 ? 'bad' : '' }, s);
  };
  const ago = (t) => { if (!t) return '-'; const s = (Date.now() - t) / 1000; return s < 90 ? Math.round(s) + 's' : s < 5400 ? Math.round(s / 60) + 'm' : (s / 3600).toFixed(1) + 'h'; };
  const short = (m) => m ? m.slice(0, 4) + '\\u2026' + m.slice(-4) : '';
  const dex = (m) => el('a', { href: 'https://dexscreener.com/solana/' + encodeURIComponent(m), target: '_blank', rel: 'noopener noreferrer' }, short(m));

  function table(node, headers, rows, empty) {
    node.replaceChildren();
    node.append(el('thead', null, el('tr', null, ...headers.map(([h, num]) => el('th', num ? { class: 'num' } : null, h)))));
    const body = el('tbody');
    if (rows.length === 0) body.append(el('tr', null, el('td', { class: 'muted', colspan: String(headers.length) }, empty)));
    for (const r of rows) body.append(el('tr', null, ...r.map((c, i) => el('td', headers[i][1] ? { class: 'num' } : (headers[i][2] ? { class: 'wrap' } : null), c))));
    node.append(body);
  }

  async function api(path, init) {
    const res = await fetch('/api' + path, { ...init, headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' } });
    if (res.status === 401) { showLogin('Wrong token.'); throw new Error('unauthorized'); }
    const body = await res.json();
    if (body.setup) { showLogin(); throw new Error('setup needed'); }
    if (!res.ok) throw new Error(body.error || ('HTTP ' + res.status) + (body.startError ? ': ' + body.startError : ''));
    return body;
  }

  function showLogin(msg) { $('app').hidden = true; $('login').hidden = false; $('loginErr').textContent = msg || ''; checkSetup(); }
  /** Asks the Worker (no token needed) whether DASHBOARD_TOKEN is configured, and shows the setup steps if not. */
  async function checkSetup() {
    try { const r = await fetch('/setup'); const b = await r.json(); $('setup').hidden = !!b.ready; } catch { /* ignore */ }
  }
  $('loginForm').addEventListener('submit', (e) => { e.preventDefault(); token = $('token').value.trim(); localStorage.setItem('trencher.token', token); start(); });
  $('logout').addEventListener('click', () => { localStorage.removeItem('trencher.token'); token = ''; showLogin(); });

  document.querySelectorAll('header button[data-action]').forEach((b) => b.addEventListener('click', async () => {
    const action = b.dataset.action;
    if (action === 'kill' && !confirm('Stop all entries and SELL every open position now?')) return;
    const reason = action === 'pause' || action === 'kill' ? (prompt('Reason (optional)') || undefined) : undefined;
    try { await api('/control', { method: 'POST', body: JSON.stringify({ action, reason }) }); refresh(); } catch (e) { alert(e.message); }
  }));

  function tile(label, value, sub) { return el('div', { class: 'tile' }, el('div', { class: 'label' }, label), el('div', { class: 'value' }, value), el('div', { class: 'sub' }, sub || '')); }

  async function refresh() {
    let st;
    try { st = await api('/status'); } catch (e) { $('banner').hidden = false; $('banner').textContent = 'Cannot reach the trader: ' + e.message; return; }
    const [positions, trades, report, decisions, logs] = await Promise.all([
      api('/positions'), api('/trades?limit=25'), api('/report?days=30'), api('/decisions?limit=25'), api('/logs?limit=150'),
    ]);
    const e = st.engine;
    $('mode').textContent = e.mode === 'live' ? 'LIVE' : 'paper';
    $('mode').className = 'pill' + (e.mode === 'live' ? ' live' : '');
    $('strategy').textContent = e.strategy;
    $('gate').textContent = e.gate.ok ? 'entries open' : 'entries blocked';
    $('updated').textContent = 'tick ' + ago(e.lastTickAt) + ' ago';
    const c = e.controls || {};
    const notes = [];
    if (c.killed) notes.push('KILL SWITCH engaged (' + (c.reason || 'operator') + '). Positions are being sold; press Reset to trade again.');
    else if (c.paused) notes.push('Paused (' + (c.reason || 'operator') + '): no new entries, open positions still managed.');
    if (!e.gate.ok && !c.paused) notes.push('Entries blocked: ' + e.gate.reason);
    if (e.preBuyBlocked) notes.push('On-chain pre-buy check has refused ' + e.preBuyBlocked + ' buy(s) since start.');
    if (!st.started) notes.push('Engine not started yet: it starts on the next cron run, or any API call to /api/ensure.');
    $('banner').hidden = notes.length === 0;
    $('banner').textContent = notes.join(' ');

    const t = report.trades;
    $('tiles').replaceChildren(
      tile('Equity', fmt(e.equity, 3) + ' SOL', 'cash ' + fmt(e.cash, 3) + ' SOL'),
      tile('PnL today', signed(e.pnlToday, 4, ' SOL'), 'realised, UTC day'),
      tile('PnL (30 days)', signed(t.pnlSol, 4, ' SOL'), t.closed + ' trades, ' + t.winRatePct + '% won'),
      tile('Open positions', String(e.open), 'exposure ' + fmt(e.exposure, 3) + ' SOL'),
      tile('Profit factor', t.profitFactor == null ? '-' : String(t.profitFactor), 'gross wins / gross losses'),
      tile('Screened (24h)', String(report.screenings24h.total), report.screenings24h.passed + ' passed every filter'),
    );

    table($('positions'), [['Token'], ['Mint'], ['Age'], ['Cost', 1], ['Value', 1], ['Move', 1], ['Peak', 1], ['TP hit', 1], ['Liquidity', 1], ['']],
      positions.map((p) => {
        const basis = p.costSol * Number(BigInt(p.tokensHeld) * 1000000n / (BigInt(p.tokensBought) || 1n)) / 1e6;
        return [p.symbol, dex(p.mint), ago(p.openedAt), fmt(basis), fmt(p.lastValueSol), signed((p.lastMultiple - 1) * 100, 1, '%'),
          signed((p.peakMultiple - 1) * 100, 1, '%'), String(p.state.tpFilled), p.state.lastLiquidityUsd ? '$' + Math.round(p.state.lastLiquidityUsd).toLocaleString() : '-',
          el('button', { class: 'danger', onclick: async () => { if (confirm('Sell all ' + p.symbol + '?')) { try { await api('/control', { method: 'POST', body: JSON.stringify({ action: 'sell', mint: p.mint }) }); refresh(); } catch (err) { alert(err.message); } } } }, 'Sell')];
      }), 'No open positions.');

    table($('trades'), [['Token'], ['Closed'], ['Cost', 1], ['Out', 1], ['PnL', 1], ['Reason', 0, 1]],
      trades.map((x) => [x.symbol, ago(x.closedAt) + ' ago', fmt(x.costSol), fmt(x.proceedsSol), signed(x.pnlPct, 1, '%'), x.reason]), 'No closed trades yet.');

    $('perf').replaceChildren(
      el('p', null, 'Average ', signed(t.avgPnlPct, 1, '%'), ', median ', signed(t.medianPnlPct, 1, '%'), ', best ', signed(t.bestPct, 1, '%'), ', worst ', signed(t.worstPct, 1, '%'), ', average hold ' + t.avgHoldMinutes + ' min, max drawdown ' + fmt(t.maxDrawdownSol, 4) + ' SOL.'),
      (() => { const n = el('table'); table(n, [['Exit reason'], ['Trades', 1], ['PnL', 1]], t.byExitReason.map((r) => [r.reason, String(r.n), signed(r.pnlSol, 4, ' SOL')]), 'No exits yet.'); return n; })(),
    );

    const rd = report.readiness;
    $('readyPill').textContent = rd.ready ? 'ready' : 'not ready';
    table($('readiness'), [['Check'], ['Status'], ['Detail', 0, 1]],
      rd.checks.map((c) => [c.id.replace(/_/g, ' '), el('span', { class: c.ok ? 'good' : 'bad' }, c.ok ? '\u2713 pass' : '\u2717 not yet'), c.detail]), '');

    const g = report.shadow;
    const pctCell = (x) => (x == null ? '-' : x + '%');
    const mult = (x) => (x == null ? '-' : (x >= 1 ? '+' : '\\u2212') + Math.abs((x - 1) * 100).toFixed(0) + '%');
    table($('shadow'), [['Group'], ['Tokens', 1], ['Settled', 1], ['Rugged', 1], ['Median 1h', 1], ['Median 4h', 1], ['Hit +50%', 1], ['Hit 2x', 1]],
      [['Passed filters', g.passed], ['Rejected', g.rejected], ['All', g.all]].map(([n, x]) => [n, String(x.n), String(x.settled), pctCell(x.rugRatePct), mult(x.medianX60), mult(x.medianX240), pctCell(x.hit50Pct), pctCell(x.hit100Pct)]), '');

    table($('filters'), [['Filter'], ['Rejected', 1], ['Later rugged', 1], ['Went 2x anyway', 1]],
      report.filters.map((f) => [f.id, String(f.rejected), pctCell(f.rugRatePct), pctCell(f.missedWinnersPct)]), 'No rejections tracked yet.');

    table($('decisions'), [['When'], ['Token'], ['Action'], ['Conviction', 1], ['Why', 0, 1]],
      decisions.map((d) => [ago(d.at) + ' ago', d.symbol || short(d.mint), d.action, fmt(d.conviction, 2), d.rationale || '']), 'No decisions yet.');

    const ds = st.discovery;
    const srcRows = Object.entries(ds.sources).map(([k, v]) => [k, v.connected ? 'connected' : 'DOWN', String(v.events), String(v.firstSightings)]);
    if (ds.rugFeed) srcRows.push(['rug feed', ds.rugFeed.connected ? 'connected' : 'DOWN', String(ds.rugFeed.events), '-']);
    table($('sources'), [['Source'], ['State'], ['Events', 1], ['First', 1]], srcRows, 'No sources.');
    $('sources').append(el('caption', { class: 'muted', style: 'caption-side: bottom; text-align: left; padding-top: 8px' },
      'Launches ' + ds.launches + ', graduations ' + ds.graduations + ', watchlist ' + ds.watchlist.total + ' (' + ds.watchlist.queued + ' queued), known rugs ' + ds.rugsKnown + ', RPC calls ' + st.rpc.calls + ' (' + st.rpc.rateLimited + ' rate-limited)'));

    $('logs').replaceChildren(...logs.slice().reverse().map((l) => el('div', { class: l.level === 'warn' || l.level === 'error' ? 'warn' : '' },
      new Date(l.at).toLocaleTimeString() + ' ' + l.level.toUpperCase() + ' ' + l.msg + (l.meta ? ' ' + JSON.stringify(l.meta) : ''))));
  }

  let timer;
  function start() {
    if (!token) return showLogin();
    $('login').hidden = true; $('app').hidden = false;
    clearInterval(timer);
    refresh().catch(() => {});
    timer = setInterval(() => refresh().catch(() => {}), 10000);
  }
  start();
})();
</script>
</body>
</html>`;
