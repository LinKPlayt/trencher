/** Usage: npm run scan   - one discovery + screening pass, no trading. */
import { bootstrap } from '../bootstrap.js';
import { discoverNewSolanaTokens } from '../data/dexscreener.js';
import { failures } from '../safety/index.js';
import { screenToken } from '../safety/screener.js';

const limit = Number(process.argv[2] ?? 10);
const app = await bootstrap();
const mints = (await discoverNewSolanaTokens()).slice(0, limit);
console.log(`screening ${mints.length} tokens...\n`);

let passed = 0;
for (const mint of mints) {
  const r = await screenToken(mint, app.config, app.jup);
  if (r.verdict.safe) passed++;
  const fails = failures(r.verdict).filter((f) => f.severity === 'hard').map((f) => f.id);
  console.log(`${r.verdict.safe ? 'PASS  ' : 'REJECT'} ${r.snapshot.symbol.slice(0, 12).padEnd(12)} ${mint}  ${r.verdict.safe ? `score ${r.verdict.score}` : `@${r.stoppedAt}: ${fails.join(', ')}`}`);
}
console.log(`\n${passed}/${mints.length} passed`);
