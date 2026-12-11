"""Robustness of S3 on real crossings (the cohort D test in PREREGISTERED_D.md): reported, not part of the decision.
For each group: the pre-registered population ("real by both") and the volume check alone (known before entry),
each with stops filled 0%, 3% and 5% below the stop price; the $4k-$8k 5-minute volume band; how much the result
leans on the best trades; and the tokens the Jupiter check drops.
Usage: python3 robust.py D=dirD ALL=dirA,dirB,dirC1,dirC2,dirD"""
import json, os, sys
import numpy as np
from variants import load_dir, sim
from realcross import churn


def run(name, dirs):
    seen, res, dropped = set(), {}, []
    for d in dirs:
        m, toks = load_dir(os.path.abspath(d))
        info = json.load(open(os.path.join(os.path.abspath(d), 'cohort_info.json')))
        for tk in toks:
            if tk['mint'] in seen: continue
            seen.add(tk['mint'])
            prog = m.progress(tk['c']); hit = np.where(prog >= 0.9)[0]
            if not len(hit): continue
            base = sim(m, tk, cost=m.COSTS['low'])
            if not isinstance(base, tuple): continue
            i = hit[0]
            if churn(m, tk, i) < 0.9: continue
            jup = (info.get(tk['mint']) or {}).get('bondingCurve')
            ok_jup = bool(tk['grad']) or (jup is not None and abs(prog[-1] * 100 - jup) <= 10)
            for slip in (0.0, 0.03, 0.05):
                r = (sim(m, tk, cost=m.COSTS['low'], stop_slip=slip)[0], sim(m, tk, cost=m.COSTS['high'], stop_slip=slip)[0])
                res.setdefault(f'volume only, stop {slip:.0%} worse', []).append(r)
                if ok_jup: res.setdefault(f'both, stop {slip:.0%} worse', []).append(r)
            hi = sim(m, tk, cost=m.COSTS['high'])[0]
            if ok_jup and 4000 <= tk['v'][max(0, i - 5):i + 1].sum() <= 8000:
                res.setdefault('both, vol5 $4k-$8k', []).append((base[0], hi))
            if not ok_jup:
                dropped.append((prog[-1] * 100 - (jup if jup is not None else np.nan), base[0], hi))
    for k, rs in res.items():
        a = np.array(rs); (_, _), pl = m.boot(a[:, 0]); (_, _), ph = m.boot(a[:, 1])
        print(f'{name:4s} {k:28s} n={len(a):4d}  low {a[:,0].mean()*100:+5.1f}% (p={pl:.3f})  high {a[:,1].mean()*100:+5.1f}% (p={ph:.3f})')
    a = np.sort(np.array(res['both, stop 0% worse'])[:, 1])
    print(f'{name:4s} high cost, both: win {np.mean(a > 0)*100:.0f}%  median {np.median(a)*100:+.1f}%  mean {a.mean()*100:+.1f}%  '
          f'without top 5 {a[:-5].mean()*100:+.1f}%  without top 10 {a[:-10].mean()*100:+.1f}%')
    if dropped:
        b = np.array(dropped); g = b[:, 0][~np.isnan(b[:, 0])]
        print(f'{name:4s} dropped by the Jupiter check: {len(b)}  gap (price minus Jupiter, points) median {np.median(g):+.0f}, '
              f'over +30: {(g > 30).sum()}  low {b[:,1].mean()*100:+.1f}%  high {b[:,2].mean()*100:+.1f}%')


if __name__ == '__main__':
    for arg in sys.argv[1:]:
        name, dirs = arg.split('=')
        run(name, dirs.split(','))
