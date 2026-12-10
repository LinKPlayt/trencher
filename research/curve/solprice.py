"""SOL/USD 1-minute closes from Jupiter's public chart API, for converting token USD candles to SOL.

Usage: COHORT=data/A python3 solprice.py DAYS_BACK   (writes $COHORT/sol1m.json as [[unix_seconds, usd], ...])
"""
import json, os, sys, time
import requests

D = os.path.abspath(os.environ.get('COHORT') or os.path.dirname(os.path.abspath(__file__)))
SOL = 'So11111111111111111111111111111111111111112'
days = float(sys.argv[1]) if len(sys.argv) > 1 else 3
s = requests.Session(); s.headers['user-agent'] = 'research-client'

start = time.time() - days * 86_400
to, rows = int(time.time() * 1000), {}
while True:
    r = s.get(f'https://datapi.jup.ag/v2/charts/{SOL}', params={'interval': '1_MINUTE', 'to': to, 'candles': 1000, 'type': 'price'}, timeout=30)
    r.raise_for_status()
    cs = r.json().get('candles') or []
    if not cs:
        break
    for c in cs:
        rows[c['time']] = c['close']
    oldest = min(c['time'] for c in cs)
    if oldest <= start:
        break
    to = oldest * 1000 - 1
    time.sleep(0.3)
os.makedirs(D, exist_ok=True)
out = sorted([t, p] for t, p in rows.items() if t >= start - 3600)
json.dump(out, open(os.path.join(D, 'sol1m.json'), 'w'))
print(len(out), 'minutes from', time.strftime('%Y-%m-%d %H:%M', time.gmtime(out[0][0])), 'to', time.strftime('%Y-%m-%d %H:%M', time.gmtime(out[-1][0])))
