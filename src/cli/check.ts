/** Usage: npm run check -- <MINT>   - run the full safety pipeline on one token and print every filter. */
import { bootstrap } from '../bootstrap.js';
import { screenToken } from '../safety/screener.js';
import { evaluate } from '../safety/index.js';
import { realHolders } from '../safety/filters.js';
import { getReport, normaliseReport } from '../data/rugcheck.js';
import { withCreatorIntel } from '../discovery/launchInfo.js';

const mint = process.argv[2];
if (!mint) { console.error('usage: npm run check -- <MINT>'); process.exit(1); }

const app = await bootstrap();
const creators = app.hub.creators;
const entry = app.hub.watchlist.get(mint);
const launch = entry ? app.engine.launchInfo(entry) : withCreatorIntel({ platform: 'unknown' }, mint, creators);
const r = await screenToken(mint, app.config, app.jup, {
  launch, creators, bundles: app.discovery.bundles, early: entry?.early, devWallets: entry?.devWallets,
});
// Run every filter against whatever we gathered, so the report is complete even after an early stop.
if (!r.snapshot.risk) {
  r.snapshot.risk = await getReport(mint)
    .then((rep) => normaliseReport(rep, r.snapshot.market ? [r.snapshot.market.pairAddress] : []))
    .catch(() => undefined);
}
if (!r.snapshot.bundle && r.snapshot.risk && app.discovery.bundles) {
  const dev = [...new Set([...(entry?.devWallets ?? []), ...(r.snapshot.launch?.creator ? [r.snapshot.launch.creator] : [])])];
  r.snapshot.bundle = await app.discovery.bundles.analyze(realHolders(r.snapshot), entry?.early, dev);
}
if (!r.snapshot.tradability) {
  r.snapshot.tradability = await app.jup.roundTrip(mint, app.config.risk.positionSizeSol, app.config.risk.slippageBps);
}
const full = evaluate(r.snapshot, app.config.safety);

console.log(`\n${r.snapshot.symbol} (${r.snapshot.name})  ${mint}`);
console.log(`verdict: ${full.safe ? 'SAFE' : 'REJECT'}   score: ${full.score}`);
const l = r.snapshot.launch;
if (l?.creator) {
  console.log(`creator: ${l.creator}  launches 24h: ${l.creatorLaunches24h ?? '?'}  known launches: ${l.creatorKnownLaunches ?? '?'}  rugs: ${l.creatorRugs ?? 0}${l.creatorManyRugged ? '  [REPEAT RUGGER]' : ''}`);
}
const b = r.snapshot.bundle;
if (b) {
  const e = b.early ? `creation-block bundle ${b.early.bundlePct}% (${b.early.bundleWallets.length} wallets), snipers ${b.early.sniperPct}%, multi-wallet txs ${b.early.multiWalletTxs}${b.early.complete ? '' : ' [partial]'}` : 'launch not observed';
  console.log(`bundles: ${e}`);
  console.log(`         insiders hold ${b.insiderHoldingPct}%, ${b.clusters.length} funding clusters (largest ${b.maxClusterPct}%), dev-linked ${b.devLinkedPct}%, fresh top-10 ${Math.round(b.freshTop10Ratio * 100)}%, ${b.walletsAnalyzed} wallets checked`);
  for (const c of b.clusters.slice(0, 3)) console.log(`         cluster ${c.funder} -> ${c.wallets.length} wallets, ${c.holdingPct}%${c.devLinked ? ' [DEV-LINKED]' : ''}`);
}
console.log('');
for (const f of full.results) {
  const mark = f.pass ? 'PASS' : f.severity === 'hard' ? 'FAIL' : 'WARN';
  console.log(`  ${mark.padEnd(4)}  ${f.id.padEnd(18)} ${f.reason}`);
}
