import { Controls } from '../control/controls.js';
import { config } from '../node/env.js';
import { openDb } from '../store/db.js';

/**
 * Operator controls for a running (or stopped) bot sharing the same database:
 *   npm run ctl -- status | pause [reason] | resume | kill [reason] | reset
 * kill = stop entries and exit all positions on the next tick; reset clears pause + kill.
 */
const [cmd = 'status', ...rest] = process.argv.slice(2);
const db = openDb(config.dbPath);
const c = new Controls(db);
const reason = rest.join(' ') || undefined;
switch (cmd) {
  case 'pause': c.pause(reason); break;
  case 'resume': c.resume(); break;
  case 'kill': c.kill(reason); break;
  case 'reset': c.reset(); break;
  case 'status': break;
  default: console.error(`unknown command "${cmd}" (status|pause|resume|kill|reset)`); process.exit(1);
}
console.log(JSON.stringify(c.state(), null, 2));
db.close();
