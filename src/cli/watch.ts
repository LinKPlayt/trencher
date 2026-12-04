/**
 * Usage: npm run watch [-- --launches]
 * Live feed of graduations (and optionally every launch) from all discovery sources,
 * plus per-source health and latency. No screening, no trading.
 */
import { config } from '../node/env.js';
import { openDb } from '../store/db.js';
import { createDiscovery } from '../discovery/index.js';
import { setLogLevel } from '../logger.js';

setLogLevel('warn');
const showLaunches = process.argv.includes('--launches');
const showBundles = process.argv.includes('--bundles');
const { hub, snipers, early } = createDiscovery(config, openDb(config.dbPath));

// event key -> { source, t } of first sighting; used to measure how far behind the other sources are.
const first = new Map<string, { source: string; t: number }>();
const lag: Record<string, number[]> = {};
const time = () => new Date().toISOString().slice(11, 19);

hub.onEvent((e, entry, isFirst) => {
  const key = `${e.kind}:${e.mint}`;
  if (isFirst) first.set(key, { source: e.source, t: e.detectedAt });
  else {
    const f = first.get(key);
    if (f && f.source !== e.source) (lag[`${e.source} behind ${f.source}`] ??= []).push(e.detectedAt - f.t);
    return;
  }
  if (e.kind === 'launch' && !showLaunches) return;
  const sym = (entry.symbol ?? '?').slice(0, 12).padEnd(12);
  if (e.kind === 'graduation') {
    const mins = entry.launchedAt !== undefined ? `${(((e.eventAt ?? e.detectedAt) - entry.launchedAt) / 60_000).toFixed(1)}m on curve` : 'launch not seen';
    const creator = entry.creator ? `, creator launches/24h: ${hub.creators.launchesLast24h(entry.creator)}` : '';
    console.log(`${time()} GRADUATED ${sym} ${e.mint}  (${mins}${creator}) via ${e.source}`);
  } else if (e.kind === 'launch') {
    console.log(`${time()} launch    ${sym} ${e.mint}  dev buy ${e.devBuySol?.toFixed(2) ?? '?'} SOL via ${e.source}`);
  } else {
    console.log(`${time()} listing   ${sym} ${e.mint}  via ${e.source}`);
  }
});

hub.onRug((r, isNew) => {
  if (!isNew) return;
  const tracked = hub.watchlist.get(r.mint) ? ' [was on watchlist]' : '';
  const pulled = Math.round(r.liquidityPulledUsd ?? 0);
  console.log(`${time()} RUG       ${r.mint}  ${r.timeToRugMinutes ?? '?'}m after launch, $${pulled} pulled${r.manyRugged ? ', REPEAT RUGGER' : ''}${tracked}`);
});

if (showBundles && early) {
  early.onWindow((mint, act) => {
    let bundle = 0, snipe = 0, bots = 0;
    const wallets: string[] = [];
    for (const b of act.buyers) {
      if (b.isDev) continue;
      if (!b.sharedTx && snipers.isGenericBot(b.wallet)) { bots++; continue; }
      if (b.firstSlotOffset === 0) { bundle += b.netPct; wallets.push(b.wallet.slice(0, 4)); } else snipe += b.netPct;
    }
    if (bundle < 5 && act.multiWalletTxs === 0) return;
    const sym = (hub.watchlist.get(mint)?.symbol ?? '?').slice(0, 12).padEnd(12);
    console.log(`${time()} BUNDLE    ${sym} ${mint}  creation block ${bundle.toFixed(1)}% by ${wallets.length} wallets, snipers ${snipe.toFixed(1)}%, multi-wallet txs ${act.multiWalletTxs}, bots excluded ${bots}${act.complete ? '' : ' [partial]'}`);
  });
}

hub.start();
console.log(`watching: ${config.discovery.sources.join(', ')}  (Ctrl+C to stop)\n`);

const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? 0;
setInterval(() => {
  const s = hub.stats();
  const src = Object.entries(s.sources).map(([k, v]) => `${k}:${v.connected ? 'up' : 'DOWN'}/${v.events}ev/${v.firstSightings}first`).join('  ');
  const lags = Object.entries(lag).map(([k, v]) => `${k} median ${median(v)}ms (n=${v.length})`).join('; ');
  const ew = s.earlyWindows ? `  early windows ${s.earlyWindows.closed} (open ${s.earlyWindows.open}), generic-bot candidates ${snipers.size}` : '';
  const rug = s.rugFeed ? `rugfeed:${s.rugFeed.connected ? 'up' : 'DOWN'}/${s.rugFeed.events}ev` : 'rugfeed:off';
  console.log(`\n--- ${time()} launches ${s.launches}, graduations ${s.graduations}, creators ${s.creatorsTracked}, rugs known ${s.rugsKnown} | ${src}  ${rug}${ew}${lags ? `\n    latency: ${lags}` : ''}\n`);
}, 30_000).unref();

process.on('SIGINT', () => { hub.stop(); process.exit(0); });
process.on('SIGTERM', () => { hub.stop(); process.exit(0); });
await new Promise(() => {});
