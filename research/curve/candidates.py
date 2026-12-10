"""Candidate refinements of S3, per cohort, at both cost models. Exploration on A, B and C: whatever is picked
here must pass a fresh cohort before it counts. Usage: python3 candidates.py A=dirA B=dirB C=dir1,dir2"""
import os, sys
import numpy as np
from variants import load_dir, sim


def feats(m, tk, X):
    prog = m.progress(tk['c']); hit = np.where(prog >= X)[0]
    if not len(hit): return None
    i = hit[0]; lo5 = max(0, i - 5)
    return dict(pct=prog[i], age=(tk['t'][i] + 60 - tk['at']) / 60, vol5=tk['v'][lo5:i + 1].sum(),
                vel5=prog[i] - (prog[lo5 - 1] if lo5 > 0 else 0))


RULES = {
    'S3 (90%, all)':                       (0.90, lambda f: True),
    'buy at 95%':                          (0.95, lambda f: True),
    'buy at 97%':                          (0.97, lambda f: True),
    '90%, crossing minute closes >= 95%':  (0.90, lambda f: f['pct'] >= 0.95),
    '90%, 0 to 90% within 5 min':          (0.90, lambda f: f['age'] <= 5),
    '90%, crossing close >= 95% & <= 5 min': (0.90, lambda f: f['pct'] >= 0.95 and f['age'] <= 5),
    '90%, volume 5 min $4k-$8k':           (0.90, lambda f: 4000 <= f['vol5'] <= 8000),
}
data = {}
seen = set()
for arg in sys.argv[1:]:
    name, dirs = arg.split('=')
    for d in dirs.split(','):
        m, toks = load_dir(os.path.abspath(d))
        toks = [t for t in toks if t['mint'] not in seen]; seen.update(t['mint'] for t in toks)
        data.setdefault(name, []).append((m, toks))

for rule, (X, ok) in RULES.items():
    line = f'{rule:40s}'
    for name, parts in data.items():
        for cn in ('low', 'high'):
            rs = []
            for m, toks in parts:
                for tk in toks:
                    f = feats(m, tk, X)
                    if f is None or not ok(f): continue
                    r = sim(m, tk, X=X, cost=m.COSTS[cn], lookahead=True)
                    if isinstance(r, tuple): rs.append(r[0])
            r = np.array(rs)
            if cn == 'low':
                line += f' | {name} n={len(r):3d} '
            ci, p = parts[0][0].boot(r) if len(r) > 1 else ((np.nan, np.nan), np.nan)
            line += f'{cn[0]}={r.mean()*100 if len(r) else np.nan:+5.1f}% (p={p:.2f}) '
    print(line)
