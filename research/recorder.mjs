// Records every new pump.fun token and every migration from PumpPortal's free stream (research only).
import fs from 'node:fs';
const out = fs.createWriteStream(new URL('./live/stream.jsonl', import.meta.url), { flags: 'a' });
let n = 0;
function connect() {
  const ws = new WebSocket('wss://pumpportal.fun/api/data');
  ws.onopen = () => { ws.send(JSON.stringify({ method: 'subscribeNewToken' })); ws.send(JSON.stringify({ method: 'subscribeMigration' })); console.log(new Date().toISOString(), 'open'); };
  ws.onmessage = (ev) => {
    try {
      const m = JSON.parse(ev.data);
      if (!m.mint || !m.txType) return;
      out.write(JSON.stringify({ at: Date.now(), tx: m.txType, mint: m.mint, pool: m.pool, vSol: m.vSolInBondingCurve, vTok: m.vTokensInBondingCurve, mcSol: m.marketCapSol, sol: m.solAmount, init: m.initialBuy }) + '\n');
      if (++n % 500 === 0) console.log(new Date().toISOString(), n);
    } catch {}
  };
  ws.onclose = () => { console.log(new Date().toISOString(), 'closed, reconnect'); setTimeout(connect, 3000); };
  ws.onerror = () => {};
}
connect();
