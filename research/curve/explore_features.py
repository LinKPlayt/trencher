"""Exploration, not a test: single features known at the crossing, split in thirds, scored per cohort with the mid
fill at app cost (fills.py). R4 in PREREGISTERED_E.md came from this on cohorts A to D. A cell that is positive in
every cohort is a candidate for a cohort not yet opened, nothing more: with this many cells, a few pass by chance.
Usage: python3 explore_features.py A=dirA B=dirB C=dirC1,dirC2 D=dirD"""
import json, os, sys
import numpy as np
from variants import load_dir
from fills import APP, sim

CFGS = [dict(X=0.9, stop=0.25, exit_delay=1), dict(X=0.95, stop=0.15, exit_delay=0), dict(X=0.95, stop=0.25, exit_delay=0)]


def feats(m, tk, X):
    prog = m.progress(tk['c']); t, c, v = tk['t'], tk['c'], tk['v']
    i = np.where(prog >= X)[0][0]; h50 = np.where(prog >= 0.5)[0]
    return dict(
        age=(t[i] - t[0]) / 60,                                    # minutes from the first candle to the crossing
        rise=(t[i] - t[h50[0]]) / 60 if len(h50) else np.nan,      # minutes from the first close at 50% to the crossing
        vol5=v[max(0, i - 5):i + 1].sum(),                         # USD volume of the crossing candle and the 5 before
        ret5=c[i] / c[max(0, i - 5)] - 1,                          # price change over those candles
    )


if __name__ == '__main__':
    rows = {i: [] for i in range(len(CFGS))}
    seen = set()
    for arg in sys.argv[1:]:
        name, dirs = arg.split('=')
        for d in dirs.split(','):
            m, toks = load_dir(os.path.abspath(d))
            info = json.load(open(os.path.join(os.path.abspath(d), 'cohort_info.json')))
            for tk in toks:
                if tk['mint'] in seen: continue
                seen.add(tk['mint'])
                prog = m.progress(tk['c'])
                if prog.max() < 0.9: continue
                jup = (info.get(tk['mint']) or {}).get('bondingCurve')
                if not (bool(tk['grad']) or (jup is not None and abs(prog[-1] * 100 - jup) <= 10)): continue
                for k, cfg in enumerate(CFGS):
                    r = sim(m, tk, band=None, cost=APP, fill='mid', **cfg)
                    if r is not None: rows[k].append((name, r[0], feats(m, tk, cfg['X'])))
    for k, cfg in enumerate(CFGS):
        rs = rows[k]
        print('==', cfg, f'n={len(rs)} mean {np.mean([r[1] for r in rs]) * 100:+.1f}%')
        for f in ('age', 'rise', 'vol5', 'ret5'):
            x = np.array([r[2][f] for r in rs], dtype=float)
            q = np.nanpercentile(x, [100 / 3, 200 / 3])
            for lo, hi in ((-np.inf, q[0]), (q[0], q[1]), (q[1], np.inf)):
                per = {}
                for (coh, ret, _), xv in zip(rs, x):
                    if lo < xv <= hi: per.setdefault(coh, []).append(ret)
                a = [r for v in per.values() for r in v]
                if not a: continue
                print(f'   {f:5s} ({lo:9.3g},{hi:9.3g}]  n={len(a):3d} mean {np.mean(a) * 100:+5.1f}%  '
                      + ' '.join(f'{c} {np.mean(v) * 100:+5.1f}' for c, v in sorted(per.items())))
