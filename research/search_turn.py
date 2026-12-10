import pickle, sys, time
import numpy as np
from bt import load, run, stats, COST
from search_rules import EXITS, turnover_rules
toks, empty = load()
cut = int(len(toks) * 0.6)
train = toks[:cut]
rules = turnover_rules()
print('tokens', len(toks), 'rules', len(rules), flush=True)
res = []
for ri, rule in enumerate(rules):
    for en, ex in EXITS.items():
        s = stats([x[1] for x in run(train, rule, ex, COST['low'])])
        if s['n'] >= 60:
            res.append(dict(rule=rule['name'], exit=en, **s))
res.sort(key=lambda r: -r['mean'])
pickle.dump(res, open('stage1_turn.pkl', 'wb'))
for r in res[:30]:
    print(f"{r['mean']*100:6.2f}%  med {r['med']*100:6.1f}%  win {r['win']*100:4.0f}%  pf {r['pf']:4.2f}  t {r['t']:5.2f}  n {r['n']:4d}  {r['exit']:6s} {r['rule']}")
