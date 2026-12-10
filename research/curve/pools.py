"""Quote asset of each token's pump.fun curve (or its graduated pool), from Jupiter's pools endpoint."""
import glob, json, os, time, requests
from concurrent.futures import ThreadPoolExecutor
# A cohort's data lives in its own folder: COHORT=data/A python3 ...  (default: this folder)
D = os.path.abspath(os.environ.get('COHORT') or os.path.dirname(os.path.abspath(__file__)))
f = os.path.join(D, 'quotes.json')
Q = json.load(open(f)) if os.path.exists(f) else {}
s = requests.Session(); s.headers['user-agent'] = 'research-client'
ms = [os.path.basename(x)[:-5] for x in glob.glob(os.path.join(D, 'c1m', '*.json'))]
todo = [m for m in ms if m not in Q]
def get(chunk):
    for i in range(5):
        try:
            r = s.get('https://datapi.jup.ag/v1/pools?assetIds=' + ','.join(chunk), timeout=30)
            if r.status_code == 200: return chunk, r.json().get('pools') or []
        except Exception: pass
        time.sleep(1 + i)
    return chunk, None
chunks = [todo[i:i + 20] for i in range(0, len(todo), 20)]
with ThreadPoolExecutor(4) as ex:
    for chunk, pools in ex.map(get, chunks):
        if pools is None: continue
        by = {}
        for p in pools:
            b = p['baseAsset']['id']
            by.setdefault(b, []).append({'dex': p['dex'], 'type': p['type'], 'quote': p['quoteAsset'], 'bc': p.get('bondingCurve')})
        for m in chunk: Q[m] = by.get(m, [])
json.dump(Q, open(f, 'w'))
from collections import Counter
print(len(Q), Counter(next((p['quote'][:6] for p in v if p['dex'] == 'pump.fun'), (v[0]['quote'][:6] + '(' + v[0]['dex'] + ')') if v else 'none') for v in Q.values()).most_common(8))
