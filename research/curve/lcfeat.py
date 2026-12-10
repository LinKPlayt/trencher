"""What is known when a token first closes a minute at X% of its curve, and does it predict graduation?"""
import sys
import numpy as np
from lc import load, progress, simulate, COSTS

X = float(sys.argv[1]) if len(sys.argv) > 1 else 0.8


def decision_rows(toks, X):
    rows = []
    for tk in toks:
        prog = progress(tk['c'])
        hit = np.where(prog >= X)[0]
        if len(hit) == 0:
            continue
        i = hit[0]
        if i + 1 >= len(tk['t']) or prog[i] >= 0.995 or (tk['grad'] and tk['t'][i + 1] >= tk['grad']):
            continue
        lo = max(0, i - 5)
        age = (tk['t'][i] + 60 - tk['at']) / 60
        vel5 = prog[i] - (prog[lo - 1] if lo > 0 else 0.0)
        vol5 = tk['v'][lo:i + 1].sum()
        r = simulate(tk, X, exit_delay=1, stop=0.25, max_wait=60, cost=COSTS['low'])
        rows.append(dict(age=age, vel5=vel5, vol5=vol5, grad=bool(tk['grad']), ret=r[0] if isinstance(r, tuple) else np.nan, at=tk['at']))
    return rows


if __name__ == '__main__':
    toks, _ = load()
    rows = decision_rows(toks, X)
    print(f'X={X}: {len(rows)} decisions, graduated {np.mean([r["grad"] for r in rows])*100:.0f}%, mean trade {np.nanmean([r["ret"] for r in rows])*100:.1f}%')
    for f in ('age', 'vel5', 'vol5'):
        v = np.array([r[f] for r in rows])
        qs = np.percentile(v, [33.3, 66.7])
        b = np.digitize(v, qs)
        out = []
        for k in range(3):
            sel = [r for r, bb in zip(rows, b) if bb == k]
            out.append(f'{["low", "mid", "high"][k]} (<= {np.max([r[f] for r in sel]):.3g}): n={len(sel)} grad={np.mean([r["grad"] for r in sel])*100:.0f}% ret={np.nanmean([r["ret"] for r in sel])*100:+.1f}%')
        print(f'  {f}: ' + ' | '.join(out))
