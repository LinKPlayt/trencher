"""Why does 5-minute volume at the crossing matter? Finer bins, and volume relative to the net buying that moved the
curve in the same 5 minutes ("churn": 1 = every trade was a buy that stayed, higher = buyers and sellers trading back
and forth). Usage: python3 churn.py A=dirA B=dirB C=dir1,dir2"""
import os, sys
import numpy as np
from variants import load_dir, sim

K, V0, SALE = 30 * 1.073e9, 1.073e9, 793.1e6
sol_in = lambda p: K / (V0 - p * SALE) / 1e9 * 1e9 / 1e9 if False else (K / (V0 - p * SALE) - 30.0)  # SOL in the curve beyond the initial 30 virtual

rows, seen = [], set()
for arg in sys.argv[1:]:
    name, dirs = arg.split('=')
    for d in dirs.split(','):
        m, toks = load_dir(os.path.abspath(d))
        for tk in toks:
            if tk['mint'] in seen: continue
            seen.add(tk['mint'])
            prog = m.progress(tk['c']); hit = np.where(prog >= 0.9)[0]
            if not len(hit): continue
            i = hit[0]; lo5 = max(0, i - 5)
            r = sim(m, tk, cost=m.COSTS['high'], lookahead=True)
            if not isinstance(r, tuple): continue
            p0 = prog[lo5 - 1] if lo5 > 0 else 0.0
            sol_usd = m.sol_at(np.array([tk['t'][i]]))[0]
            net_usd = max(1e-9, (sol_in(prog[i]) - sol_in(p0))) * sol_usd
            vol5 = tk['v'][lo5:i + 1].sum()
            rows.append(dict(c=name, ret=r[0], grad=r[1], vol5=vol5, churn=vol5 / net_usd, net=net_usd, sol=sol_usd))

for f, edges in (('vol5', [0, 2000, 3000, 4000, 5000, 6000, 8000, 12000, 20000, 1e9]), ('churn', [0, 1.2, 1.5, 2, 3, 5, 10, 1e9])):
    print(f'--- {f} (mean return at high cost, graduated share, n)')
    for a, b in zip(edges[:-1], edges[1:]):
        line = f'{a:>7g}-{b:<7g}'
        for c in ('A', 'B', 'C'):
            rr = [r for r in rows if r['c'] == c and a <= r[f] < b]
            line += f' | {c} {np.mean([r["ret"] for r in rr])*100 if rr else np.nan:+6.1f}% g={np.mean([r["grad"] for r in rr])*100 if rr else np.nan:3.0f}% n={len(rr):3d}'
        print(line)
print('SOL/USD range', min(r['sol'] for r in rows), max(r['sol'] for r in rows))
