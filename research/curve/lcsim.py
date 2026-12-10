import itertools, sys
import numpy as np
from lc import load, simulate, boot, COSTS, progress
toks, n = load()
toks.sort(key=lambda t: t['at'])
half = len(toks) // 2
train, test = toks[:half], toks[half:]
print(f'SOL-quoted pump.fun tokens with charts: {len(toks)} (train {len(train)}, test {len(test)}), graduated {sum(1 for t in toks if t["grad"])}')
for X in (0.7, 0.8, 0.9, 0.95):
    reached = [tk for tk in toks if (progress(tk['c']) >= X).any()]
    g = sum(1 for tk in reached if tk['grad'])
    print(f'  close reached {int(X*100)}%: {len(reached)}  graduated {g} ({g/max(1,len(reached))*100:.0f}%)')
def evaluate(sample, X, delay, stop, wait, cost):
    rs, missed = [], 0
    for tk in sample:
        r = simulate(tk, X, exit_delay=delay, stop=stop, max_wait=wait, cost=cost)
        if r is None: continue
        if r == 'missed': missed += 1; continue
        rs.append(r)
    return rs, missed
grid = list(itertools.product((0.6, 0.7, 0.8, 0.85, 0.9, 0.95), (0, 1, 2, 5), (0.15, 0.25, 0.4), (10, 30, 60)))
res = []
for X, delay, stop, wait in grid:
    rs, missed = evaluate(train, X, delay, stop, wait, COSTS['low'])
    if len(rs) < 20: continue
    r = np.array([x[0] for x in rs])
    res.append((r.mean(), X, delay, stop, wait, len(rs), missed, np.mean([x[1] for x in rs])))
res.sort(key=lambda x: -x[0])
print('TRAIN top 10 (cost low): mean ret, X, exit delay min, stop, max wait, n, missed, grad rate')
for x in res[:10]: print('  ', [round(v, 3) if isinstance(v, float) else v for v in x])
print('TRAIN worst 3:', [[round(v, 3) if isinstance(v, float) else v for v in x] for x in res[-3:]])
print('== TEST (top 3 train settings, scored once)')
for x in res[:3]:
    _, X, delay, stop, wait = x[:5]
    for cn in ('low', 'high'):
        rs, missed = evaluate(test, X, delay, stop, wait, COSTS[cn])
        r = np.array([v[0] for v in rs]); g = np.array([v[1] for v in rs])
        ci, p = boot(r)
        print(f'  X={X} delay={delay} stop={stop} wait={wait} cost={cn}: n={len(r)} missed={missed} mean={r.mean()*100:.1f}% CI[{ci[0]*100:.1f},{ci[1]*100:.1f}] p(<=0)={p:.3f} '
              f'win={np.mean(r>0)*100:.0f}% grad={g.mean()*100:.0f}% | grad trades {r[g].mean()*100:.1f}% fail trades {r[~g].mean()*100 if (~g).any() else 0:.1f}%')
