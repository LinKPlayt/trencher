/** Usage: npm run check -- <MINT>   - run the full safety pipeline on one token and print every filter. */
import { bootstrap } from '../bootstrap.js';
import { screenToken } from '../safety/screener.js';
import { evaluate } from '../safety/index.js';
import { getReport, normaliseReport } from '../data/rugcheck.js';

const mint = process.argv[2];
if (!mint) { console.error('usage: npm run check -- <MINT>'); process.exit(1); }

const app = await bootstrap();
const r = await screenToken(mint, app.config, app.jup);
// Run every filter against whatever we gathered, so the report is complete even after an early stop.
if (!r.snapshot.risk) {
  r.snapshot.risk = await getReport(mint)
    .then((rep) => normaliseReport(rep, r.snapshot.market ? [r.snapshot.market.pairAddress] : []))
    .catch(() => undefined);
}
if (!r.snapshot.tradability) {
  r.snapshot.tradability = await app.jup.roundTrip(mint, app.config.risk.positionSizeSol, app.config.risk.slippageBps);
}
const full = evaluate(r.snapshot, app.config.safety);

console.log(`\n${r.snapshot.symbol} (${r.snapshot.name})  ${mint}`);
console.log(`verdict: ${full.safe ? 'SAFE' : 'REJECT'}   score: ${full.score}\n`);
for (const f of full.results) {
  const mark = f.pass ? 'PASS' : f.severity === 'hard' ? 'FAIL' : 'WARN';
  console.log(`  ${mark.padEnd(4)}  ${f.id.padEnd(18)} ${f.reason}`);
}
