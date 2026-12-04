import { buildReport, formatReport } from '../journal/report.js';
import { config } from '../node/env.js';
import { openDb } from '../store/db.js';

/** Prints the performance + filter-quality report from the journal. `--json` for machine output. */
const db = openDb(config.dbPath);
const days = Number(process.argv.find((a) => a.startsWith('--days='))?.slice(7) ?? 30);
const r = buildReport(db, config.mode, Date.now(), days * 24 * 3_600_000);
console.log(process.argv.includes('--json') ? JSON.stringify(r, null, 2) : formatReport(r));
db.close();
