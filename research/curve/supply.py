"""S3 with and without tokens that are not on the standard 1B-supply pump.fun curve (e.g. 2B-supply "mayhem" curves).
Fetches totalSupply for the traded mints from Jupiter's free token search (cached in <cohort>/supply.json).
Usage: python3 supply.py data/B [data/C ...]  (several cohort folders are pooled)."""
import json, os, sys, time, urllib.request
import numpy as np
from variants import load_dir

UA = {'User-Agent': 'research-client', 'Accept': 'application/json'}


def fetch_supply(mints, cache_path):
    cache = json.load(open(cache_path)) if os.path.exists(cache_path) else {}
    todo = [m for m in mints if m not in cache]
    for i in range(0, len(todo), 50):
        chunk = todo[i:i + 50]
        url = 'https://datapi.jup.ag/v1/assets/search?query=' + ','.join(chunk)
        for attempt in range(3):
            try:
                rows = json.load(urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=20))
                break
            except Exception as e:  # noqa: BLE001
                if attempt == 2: raise
                time.sleep(2)
        got = {r['id']: r.get('totalSupply') for r in rows if isinstance(r, dict) and r.get('id')}
        for m in chunk: cache[m] = got.get(m)
        time.sleep(0.4)
    json.dump(cache, open(cache_path, 'w'))
    return cache


res = {}
for d in sys.argv[1:]:
    m, toks = load_dir(os.path.abspath(d))
    traded = []
    for tk in toks:
        lo, hi = m.simulate(tk, 0.9, cost=m.COSTS['low']), m.simulate(tk, 0.9, cost=m.COSTS['high'])
        if isinstance(lo, tuple): traded.append((tk['mint'], lo[0], hi[0]))
    sup = fetch_supply([t[0] for t in traded], os.path.join(os.path.abspath(d), 'supply.json'))
    for mint, lo, hi in traded:
        s = sup.get(mint)
        kind = 'unknown' if s is None else 'standard' if s <= 1e9 * 1.001 else 'non-standard'
        res.setdefault(kind, []).append((lo, hi))

for kind, rs in sorted(res.items()):
    a = np.array(rs)
    print(f'{kind:13s} n={len(a):4d} low={a[:,0].mean()*100:+6.1f}% high={a[:,1].mean()*100:+6.1f}%')
keep = np.array(res.get('standard', []) + res.get('unknown', []))
for i, cn in enumerate(('low', 'high')):
    ci, p = m.boot(keep[:, i])
    print(f'S3 without non-standard curves, {cn}: n={len(keep)} mean={keep[:, i].mean()*100:+.1f}% CI[{ci[0]*100:+.1f},{ci[1]*100:+.1f}] p(<=0)={p:.3f}')
