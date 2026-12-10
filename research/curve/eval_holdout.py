"""Scores the pre-registered strategies (PREREGISTERED.md) once on the holdout cohort."""
import numpy as np
from lc import load, progress, simulate, boot, COSTS

toks, n = load()
print(f'holdout: SOL-quoted pump.fun tokens with charts {len(toks)}, graduated {sum(1 for t in toks if t["grad"])}')
for X in (0.8, 0.9):
    reached = [tk for tk in toks if (progress(tk['c']) >= X).any()]
    print(f'  close reached {int(X*100)}%: {len(reached)}, graduated {sum(1 for t in reached if t["grad"])}')


def young(tk, X):
    prog = progress(tk['c']); hit = np.where(prog >= X)[0]
    return len(hit) > 0 and (tk['t'][hit[0]] + 60 - tk['at']) / 60 <= 1.0


S = {'S0': (0.8, False), 'S1': (0.8, True), 'S2': (0.9, True), 'S3': (0.9, False)}
for name, (X, only_young) in S.items():
    sample = [tk for tk in toks if not only_young or young(tk, X)]
    for cn in ('low', 'high'):
        rs = [simulate(tk, X, exit_delay=1, stop=0.25, max_wait=60, cost=COSTS[cn]) for tk in sample]
        missed = sum(1 for r in rs if r == 'missed')
        rs = [r for r in rs if isinstance(r, tuple)]
        if not rs:
            print(name, cn, 'no trades'); continue
        r = np.array([x[0] for x in rs]); g = np.array([x[1] for x in rs])
        ci, p = boot(r)
        top5 = np.sort(r)[-5:].sum()
        print(f'{name} X={X} young={only_young} cost={cn}: n={len(r)} missed={missed} mean={r.mean()*100:+.1f}% CI[{ci[0]*100:+.1f},{ci[1]*100:+.1f}] p(<=0)={p:.3f} '
              f'median={np.median(r)*100:+.1f}% win={np.mean(r>0)*100:.0f}% gradExit={g.mean()*100:.0f}% mean without top 5={(r.sum()-top5)/max(1,len(r)-5)*100:+.1f}%')
