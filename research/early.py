"""Early post-graduation entries on 1-minute candles: is the graduation pump tradeable after realistic latency?"""
import os, itertools
os.environ.setdefault('BAR', '60'); os.environ.setdefault('SRC', 'jup1m')
import numpy as np
from bt import load, run, stats, boot, COST
toks, empty = load()
cut = int(len(toks) * 0.6)
train, test = toks[:cut], toks[cut:]
print('tokens', len(toks), 'empty', empty, 'train', len(train), 'test', len(test))
# Raw path: price at minute m relative to the price at the entry minute k
for k in (1, 2, 3, 5):
    rows = []
    for tk in toks:
        a = tk['age']; c = tk['c']; o = tk['o']
        i = np.searchsorted(a, k, side='left')  # first candle ending at/after minute k
        if i + 1 >= len(c): continue
        px = o[i + 1] if tk['t'][i + 1] == tk['end'][i] else c[i]
        r = []
        for m in (5, 10, 15, 20, 30, 60):
            j = np.searchsorted(a, k + m, side='right') - 1
            r.append(c[j] / px)
        rows.append(r)
    R = np.array(rows)
    print(f'entry at minute {k}: n {len(R)}  median mult after 5/10/15/20/30/60 min:', np.round(np.median(R, 0), 3), ' mean:', np.round(R.mean(0), 3))
