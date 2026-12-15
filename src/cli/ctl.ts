import { Controls } from '../control/controls.js';
import { config } from '../node/env.js';
import { Portfolio } from '../portfolio/portfolio.js';
import { openDb } from '../store/db.js';

/**
 * Operator controls for a running (or stopped) bot sharing the same database:
 *   npm run ctl -- status | pause [reason] | resume | kill [reason] | reset
 *   npm run ctl -- balance <sol>       paper: set the cash balance (open positions are kept)
 *   npm run ctl -- new-account [sol]   paper: start a fresh account (default PAPER_STARTING_SOL); no open positions allowed
 * kill = stop entries and exit all positions on the next tick; reset clears pause + kill.
 */
const [cmd = 'status', ...rest] = process.argv.slice(2);
const db = openDb(config.dbPath);
const c = new Controls(db);
const reason = rest.join(' ') || undefined;
const account = () => {
  const pf = new Portfolio(db, config.mode, config.mode === 'live' ? 0 : config.wallet.paperStartingSol);
  return { pf, show: () => ({ mode: pf.mode, cashSol: pf.cashSol, basisSol: pf.basisSol, openPositions: pf.positions.length, since: pf.accountSince || null }) };
};
try {
  switch (cmd) {
    case 'pause': c.pause(reason); break;
    case 'resume': c.resume(); break;
    case 'kill': c.kill(reason); break;
    case 'reset': c.reset(); break;
    case 'status': break;
    case 'balance': {
      const sol = Number(rest[0]);
      if (rest[0] === undefined || !Number.isFinite(sol)) throw new Error('usage: npm run ctl -- balance <sol>');
      const a = account();
      a.pf.setBalance(sol, 'set from the command line');
      console.log(JSON.stringify(a.show(), null, 2));
      break;
    }
    case 'new-account': {
      const sol = rest[0] === undefined ? config.wallet.paperStartingSol : Number(rest[0]);
      if (!Number.isFinite(sol)) throw new Error('usage: npm run ctl -- new-account [sol]');
      const a = account();
      if (a.pf.positions.length) throw new Error(`${a.pf.positions.length} position(s) are open: sell them first (the dashboard's reset does that for you)`);
      a.pf.resetAccount(sol, 'reset from the command line');
      console.log(JSON.stringify(a.show(), null, 2));
      break;
    }
    default: throw new Error(`unknown command "${cmd}" (status|pause|resume|kill|reset|balance|new-account)`);
  }
  if (!['balance', 'new-account'].includes(cmd)) console.log(JSON.stringify(c.state(), null, 2));
} catch (err) {
  console.error(String(err instanceof Error ? err.message : err));
  process.exitCode = 1;
} finally {
  db.close();
}
