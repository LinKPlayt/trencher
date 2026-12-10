"""Robustness checks for S3 (X=0.9, all tokens) on a cohort dir: the pre-registered simulate() vs
 (a) no lookahead in the 60-minute limit, (b) a live-like faster entry at the crossing candle's close (app polls every 15 s).
(c) stop fills 3% and 5% below the stop price (paper plays in the app filled their stops about 3-5% worse than the
backtest assumes).
Usage: python3 variants.py data/B data/C ...  (several cohort folders are pooled)."""
import sys, os, importlib.util
import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))


def load_dir(d):
    os.environ['COHORT'] = d  # lc.py reads its cohort folder at import time
    spec = importlib.util.spec_from_file_location('lc_' + os.path.basename(d), os.path.join(HERE, 'lc.py'))
    m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
    toks, _ = m.load()
    return m, toks


def sim(m, tk, X=0.9, exit_delay=1, stop=0.25, max_wait=60, cost=None, fast=False, lookahead=False, stop_slip=0.0):
    prog = m.progress(tk['c'])
    t, o, c, l = tk['t'], tk['o'], tk['c'], tk['l']
    grad = tk['grad']
    hit = np.where(prog >= X)[0]
    if len(hit) == 0:
        return None
    i = hit[0]
    if prog[i] >= 0.995:
        return 'missed'
    if fast:
        t0, px0, j = t[i] + 60, c[i], i + 1
        if grad and grad <= t0:
            return 'missed'
    else:
        j = i + 1
        if j >= len(t):
            return None
        t0, px0 = t[j], o[j]
        if grad and t0 >= grad:
            return 'missed'
    entry = px0 * (1 + cost['buy'])
    for k in range(j, len(t)):
        if grad and t[k] >= grad + exit_delay * 60:
            return (o[k] * (1 - cost['sell']) / entry - 1, True)
        if not grad or t[k] + 60 <= grad:
            if l[k] <= px0 * (1 - stop):
                # stop_slip: a fast-falling curve keeps dropping between the trigger and the fill
                return (min(px0 * (1 - stop), o[k]) * (1 - stop_slip) * (1 - cost['sell']) / entry - 1, False)
            if (t[k] - t0) / 60 >= max_wait and not (lookahead and grad and grad - t[k] < 120):
                return (c[k] * (1 - cost['sell']) / entry - 1, False)
    if not grad:
        return (c[-1] * (1 - cost['sell']) / entry - 1, False)
    return None  # graduated but no candle after the exit time: cannot price the exit


if __name__ == '__main__':
    rows = {}
    for d in sys.argv[1:]:
        m, toks = load_dir(os.path.abspath(d))
        for name, kw in {'pre-registered': dict(lookahead=True), 'no lookahead': dict(), 'fast entry, no lookahead': dict(fast=True),
                         'stop fills 3% worse': dict(lookahead=True, stop_slip=0.03), 'stop fills 5% worse': dict(lookahead=True, stop_slip=0.05)}.items():
            for cn in ('low', 'high'):
                rs = [sim(m, tk, cost=m.COSTS[cn], **kw) for tk in toks]
                rows.setdefault((name, cn), []).extend(r for r in rs if isinstance(r, tuple))
                rows.setdefault((name, cn, 'missed'), []).extend(1 for r in rs if r == 'missed')
        boot = m.boot

    for (name, cn), rs in [(k, v) for k, v in rows.items() if len(k) == 2]:
        r = np.array([x[0] for x in rs]); g = np.array([x[1] for x in rs])
        ci, p = boot(r)
        top5 = np.sort(r)[-5:].sum()
        print(f'{name:26s} {cn:4s} n={len(r)} missed={len(rows[(name, cn, "missed")])} mean={r.mean()*100:+.1f}% CI[{ci[0]*100:+.1f},{ci[1]*100:+.1f}] '
              f'p={p:.3f} median={np.median(r)*100:+.1f}% win={np.mean(r>0)*100:.0f}% grad={g.mean()*100:.0f}% exTop5={(r.sum()-top5)/max(1,len(r)-5)*100:+.1f}%')
