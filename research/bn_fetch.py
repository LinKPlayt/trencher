"""Binance public archive klines (research only). Full history per symbol, 4h and 1d."""
import json, os, sys, time, requests
D = os.path.dirname(os.path.abspath(__file__))
s = requests.Session(); s.headers['user-agent'] = 'research-client'
SYMS = 'SOL BTC ETH JUP BONK WIF JTO PYTH RAY W RENDER BOME PNUT ACT PENGU TRUMP TNSR IO KMNO ME ORCA HNT POPCAT MEW GOAT MOODENG AI16Z FARTCOIN JITO DRIFT ZEUS GRASS MELANIA SAMO'.split()
for sym in SYMS:
    for iv in ('4h', '1d'):
        f = os.path.join(D, 'bn', f'{sym}_{iv}.json')
        if os.path.exists(f): continue
        rows, start = [], 0
        while True:
            r = s.get('https://data-api.binance.vision/api/v3/klines', params={'symbol': sym + 'USDT', 'interval': iv, 'startTime': start, 'limit': 1000}, timeout=30)
            if r.status_code != 200: break
            page = r.json()
            if not page: break
            rows += [[x[0], float(x[1]), float(x[2]), float(x[3]), float(x[4]), float(x[7])] for x in page]
            start = page[-1][0] + 1
            if len(page) < 1000: break
        if rows:
            json.dump(rows, open(f, 'w'))
        print(sym, iv, len(rows), time.strftime('%Y-%m-%d', time.gmtime(rows[0][0] / 1000)) if rows else 'none', flush=True)
