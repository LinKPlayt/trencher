"""S3 on real crossings only. The backtest derives curve progress from the price, assuming the standard curve; some
SOL-quoted pump.fun tokens are on curves where that is badly wrong (price "90%" while the curve is ~5% sold). The app
never trades those (it filters on Jupiter's own progress). Two independent ways to drop them:
  volume  - known before entry: the volume in the 5 minutes up to the crossing must be at least 0.9x the net buying
            the price move implies (less is impossible on a standard curve);
  jupiter - after the fact, data check only: a token that did not graduate must end where Jupiter says its curve is
            (within 10 points).
Usage: python3 realcross.py A=dirA B=dirB C=dir1,dir2 [D=...]"""
import json, os, sys
import numpy as np
from variants import load_dir, sim

K, V0, SALE = 30 * 1.073e9, 1.073e9, 793.1e6
sol_in = lambda p: K / (V0 - p * SALE) - 30.0  # SOL put into the curve at progress p (standard curve)


def churn(m, tk, i):
    prog = m.progress(tk['c']); lo5 = max(0, i - 5)
    p0 = prog[lo5 - 1] if lo5 > 0 else 0.0
    net_usd = max(1e-9, sol_in(prog[i]) - sol_in(p0)) * m.sol_at(np.array([tk['t'][i]]))[0]
    return tk['v'][lo5:i + 1].sum() / net_usd


if __name__ == '__main__':
    res, seen = {}, set()
    for arg in sys.argv[1:]:
        name, dirs = arg.split('=')
        for d in dirs.split(','):
            m, toks = load_dir(os.path.abspath(d))
            info = json.load(open(os.path.join(os.path.abspath(d), 'cohort_info.json')))
            for tk in toks:
                if tk['mint'] in seen: continue
                seen.add(tk['mint'])
                prog = m.progress(tk['c']); hit = np.where(prog >= 0.9)[0]
                if not len(hit): continue
                lo, hi = sim(m, tk, cost=m.COSTS['low']), sim(m, tk, cost=m.COSTS['high'])  # no lookahead
                if not isinstance(lo, tuple): continue
                jup = (info.get(tk['mint']) or {}).get('bondingCurve')
                ok_vol = churn(m, tk, hit[0]) >= 0.9
                ok_jup = bool(tk['grad']) or (jup is not None and abs(prog[-1] * 100 - jup) <= 10)
                for rule, ok in (('all (pre-registered S3)', True), ('real by volume', ok_vol), ('real by Jupiter', ok_jup), ('real by both', ok_vol and ok_jup)):
                    if ok: res.setdefault((rule, name), []).append((lo[0], hi[0], lo[1]))
        boot = m.boot

    for (rule, name), rs in res.items():
        a = np.array(rs); (cl, ch), pl = boot(a[:, 0]); (_, _), ph = boot(a[:, 1])
        print(f'{rule:24s} {name}: n={len(a):3d} graduated {a[:, 2].mean()*100:3.0f}%  low {a[:, 0].mean()*100:+5.1f}% (p={pl:.3f})  '
              f'high {a[:, 1].mean()*100:+5.1f}% (p={ph:.3f})  median {np.median(a[:, 1])*100:+6.1f}%')
