"""Does anything known at the 90% crossing separate winners from losers, the same way in every cohort?
For each feature: S3 trades split into thirds by that feature (cut points from all cohorts pooled), mean return
at HIGH cost per third, per cohort. Only a feature that sorts returns the same way in A, B and C is worth a test.
Usage: python3 features.py A=dirA B=dirB C=dir1,dir2"""
import os, sys
import numpy as np
from variants import load_dir

X = 0.9
rows = []
seen = set()
for arg in sys.argv[1:]:
    name, dirs = arg.split('=')
    for d in dirs.split(','):
        m, toks = load_dir(os.path.abspath(d))
        for tk in toks:
            if tk['mint'] in seen: continue
            seen.add(tk['mint'])
            r = m.simulate(tk, X, cost=m.COSTS['high'])
            if not isinstance(r, tuple): continue
            prog = m.progress(tk['c']); i = np.where(prog >= X)[0][0]
            t, c, v = tk['t'], tk['c'], tk['v']
            p80 = np.where(prog >= 0.8)[0][0]
            lo5 = max(0, i - 5)
            peak_before = prog[:i].max() if i > 0 else 0.0
            rows.append(dict(cohort=name, ret=r[0], grad=r[1],
                age=(t[i] + 60 - tk['at']) / 60,                        # minutes from launch to the crossing
                pct=prog[i],                                             # progress at the crossing close
                jump=prog[i] - (prog[i - 1] if i > 0 else 0),            # progress gained in the crossing minute
                vel5=prog[i] - (prog[lo5 - 1] if lo5 > 0 else 0),        # progress gained in the last 5 minutes
                vol5=v[lo5:i + 1].sum(),                                 # USD volume in the last 5 minutes
                from80=(t[i] - t[p80]) / 60,                             # minutes from 80% to 90%
                dip=peak_before - min(prog[i], peak_before),             # hmm: 0 unless it had been higher before
                wick=(tk['h'][i] - c[i]) / c[i],                          # upper wick of the crossing candle
                hour=int((t[i] // 3600) % 24),                           # UTC hour
            ))

cohorts = sorted({r['cohort'] for r in rows})
print('trades', {c: sum(1 for r in rows if r['cohort'] == c) for c in cohorts})
for f in ('age', 'pct', 'jump', 'vel5', 'vol5', 'from80', 'wick', 'hour'):
    x = np.array([r[f] for r in rows], dtype=float)
    q1, q2 = np.nanpercentile(x, [33.3, 66.7])
    line = f'{f:7s} cuts {q1:9.3g} {q2:9.3g} |'
    for c in cohorts:
        rr = [r for r in rows if r['cohort'] == c]
        xs = np.array([r[f] for r in rr]); ret = np.array([r['ret'] for r in rr])
        parts = [ret[xs <= q1], ret[(xs > q1) & (xs <= q2)], ret[xs > q2]]
        line += f' {c}: ' + ' '.join(f'{p.mean()*100:+6.1f}' if len(p) else '   n/a' for p in parts) + ' |'
    print(line)
