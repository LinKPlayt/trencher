"""5-minute candles (USD) for every real graduation, from Jupiter's public chart API. Loops until the graduation scan ends."""
import json, os, time, threading, requests
from concurrent.futures import ThreadPoolExecutor
D = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(D, 'jup1m'); os.makedirs(OUT, exist_ok=True)
MIN_SOL0 = 20
local = threading.local()
def fetch(g):
    f = os.path.join(OUT, g['mint'] + '.json')
    if os.path.exists(f): return 0
    if not hasattr(local, 's'):
        local.s = requests.Session(); local.s.headers['user-agent'] = 'research-client'
    to = min(int(time.time()), g['at'] + 990 * 60) * 1000
    for i in range(8):
        try:
            r = local.s.get(f"https://datapi.jup.ag/v2/charts/{g['mint']}?interval=1_MINUTE&to={to}&candles=1000&type=price", timeout=30)
            if r.status_code == 429: time.sleep(2 + 2 * i); continue
            if r.status_code != 200: time.sleep(1 + i); continue
            c = r.json().get('candles') or []
            o = [[x['time'], x['open'], x['high'], x['low'], x['close'], x['volume']] for x in c]
            json.dump({'mint': g['mint'], 'at': g['at'], 'sol0': g.get('sol0'), 'ohlcv': o}, open(f, 'w'))
            return 1
        except Exception:
            time.sleep(1 + i)
    return 0
def running():
    return os.system("pgrep -f 'collect.py .* grads' >/dev/null") == 0
while True:
    run = running()
    G = json.load(open(os.path.join(D, 'grads.json')))
    todo = [g for g in G.values() if g and g.get('sol0', 0) >= MIN_SOL0]
    with ThreadPoolExecutor(4) as ex:
        n = sum(ex.map(fetch, todo))
    print(time.strftime('%H:%M:%S'), 'real', len(todo), 'new', n, 'files', len(os.listdir(OUT)), flush=True)
    if not run: break
    time.sleep(30)
