"""The pre-registered strategies (same rules as eval_holdout.py) scored on one or more cohort folders pooled,
e.g. a holdout downloaded in two parts, or two holdouts together.
Usage: python3 eval_pooled.py data/C1 data/C2"""
import os, sys
import numpy as np
from variants import load_dir

S = {'S0': (0.8, False), 'S1': (0.8, True), 'S2': (0.9, True), 'S3': (0.9, False)}
res, info, seen = {}, {'tokens': 0, 'graduated': 0, 'reach90': 0, 'reach90grad': 0}, set()
for d in sys.argv[1:]:
    m, toks = load_dir(os.path.abspath(d))
    toks = [t for t in toks if t['mint'] not in seen]  # adjacent download windows can share a boundary token
    seen.update(t['mint'] for t in toks)
    info['tokens'] += len(toks); info['graduated'] += sum(1 for t in toks if t['grad'])
    r90 = [t for t in toks if (m.progress(t['c']) >= 0.9).any()]
    info['reach90'] += len(r90); info['reach90grad'] += sum(1 for t in r90 if t['grad'])

    def young(tk, X):
        prog = m.progress(tk['c']); hit = np.where(prog >= X)[0]
        return len(hit) > 0 and (tk['t'][hit[0]] + 60 - tk['at']) / 60 <= 1.0
    for name, (X, only_young) in S.items():
        sample = [tk for tk in toks if not only_young or young(tk, X)]
        for cn in ('low', 'high'):
            rs = [m.simulate(tk, X, exit_delay=1, stop=0.25, max_wait=60, cost=m.COSTS[cn]) for tk in sample]
            res.setdefault((name, X, only_young, cn, 'missed'), []).extend(1 for r in rs if r == 'missed')
            res.setdefault((name, X, only_young, cn), []).extend(r for r in rs if isinstance(r, tuple))
    boot = m.boot

print(f"pooled {' + '.join(os.path.basename(os.path.abspath(d)) for d in sys.argv[1:])}: tokens {info['tokens']}, graduated {info['graduated']}, "
      f"reached 90% {info['reach90']} of which graduated {info['reach90grad']}")
for key, rs in res.items():
    if key[-1] == 'missed': continue
    name, X, only_young, cn = key
    if not rs: print(name, cn, 'no trades'); continue
    r = np.array([x[0] for x in rs]); g = np.array([x[1] for x in rs])
    ci, p = boot(r)
    top5 = np.sort(r)[-5:].sum()
    print(f'{name} X={X} young={only_young} cost={cn}: n={len(r)} missed={len(res[key + ("missed",)])} mean={r.mean()*100:+.1f}% CI[{ci[0]*100:+.1f},{ci[1]*100:+.1f}] '
          f'p(<=0)={p:.3f} median={np.median(r)*100:+.1f}% win={np.mean(r>0)*100:.0f}% gradExit={g.mean()*100:.0f}% mean without top 5={(r.sum()-top5)/max(1,len(r)-5)*100:+.1f}%')
