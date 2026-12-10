"""
Stage 1: entry rules x a few standard exits, on the TRAIN part only (first 60% of graduations by time).
Rules use only what DexScreener reports for a pair (price change 5m/1h/6h/24h, volumes, age, market cap),
so a winner can be run by the app exactly as tested. A few ATH-based rules are included for comparison.
"""
import pickle, time
import numpy as np
from bt import load, run, stats, COST

toks, empty = load()
cut = int(len(toks) * 0.6)
train, test = toks[:cut], toks[cut:]
print(f'tokens {len(toks)} (+{empty} with <6 candles), train {len(train)}, test {len(test)}', flush=True)

from search_rules import EXITS, rules as _rules
rules = _rules()

print('rules', len(rules), 'exits', len(EXITS), flush=True)
t0 = time.time()
res = []
for ri, rule in enumerate(rules):
    for en, ex in EXITS.items():
        tr = run(train, rule, ex, COST['low'])
        s = stats([x[1] for x in tr])
        if s['n'] == 0:
            continue
        res.append(dict(rule=rule['name'], ri=ri, exit=en, **s))
    if ri % 50 == 0:
        print(ri, f'{time.time()-t0:.0f}s', flush=True)

res = [r for r in res if r['n'] >= 60]
res.sort(key=lambda r: -r['mean'])
pickle.dump(res, open('stage1.pkl', 'wb'))
print(f'\nTOP 40 on train (n>=60, low cost)')
for r in res[:40]:
    print(f"{r['mean']*100:6.2f}%  med {r['med']*100:6.1f}%  win {r['win']*100:4.0f}%  pf {r['pf']:4.2f}  t {r['t']:5.2f}  n {r['n']:4d}  {r['exit']:6s} {r['rule']}")
print('\nBY FAMILY best:')
fam = {}
for r in res:
    f = r['rule'].split()[0]
    if f not in fam:
        fam[f] = r
for f, r in fam.items():
    print(f"{f:10s} {r['mean']*100:6.2f}%  n {r['n']:4d}  t {r['t']:5.2f}  {r['exit']:6s} {r['rule']}")
base = [r for r in res if r['rule'].startswith('base')]
print('\nBASELINES:')
for r in sorted(base, key=lambda r: (r['rule'], r['exit'])):
    print(f"{r['mean']*100:6.2f}%  med {r['med']*100:6.1f}%  win {r['win']*100:4.0f}%  n {r['n']:4d}  {r['exit']:6s} {r['rule']}")
