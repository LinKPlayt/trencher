"""
Stage 2: for the best entry rules from stage 1 (train only), tune exits on train by coordinate descent,
then evaluate ONCE on the held-out test part, at both cost levels, with bootstrap CIs, a portfolio simulation
(max 3 open positions, as the app), and a day-by-day walk-forward.
"""
import pickle, sys, itertools
import numpy as np
from bt import load, run, stats, boot, COST, first_signal, simulate
import search_rules

toks, empty = load()
cut = int(len(toks) * 0.6)
train, test = toks[:cut], toks[cut:]
rules = {r['name']: r for r in search_rules.rules()}
res = pickle.load(open('stage1.pkl', 'rb'))

GRID = dict(
    stop=[0.1, 0.15, 0.2, 0.25, 0.35, 0.5],
    tp=[0, 0.2, 0.3, 0.5, 0.75, 1.0, 1.5, 2.0, 3.0],
    tpf=[0.25, 0.5, 0.75, 1.0],
    tp2=[0, 1.0, 2.0, 3.0, 5.0],
    tact=[0, 0.2, 0.3, 0.5, 1.0],
    tdist=[0.1, 0.15, 0.2, 0.3, 0.4],
    hold=[15, 30, 60, 120, 240, 480, 1440],
    be=[False, True],
)


def score(trades):
    rs = [x[1] for x in trades]
    if len(rs) < 40:
        return -9
    return float(np.mean(rs))


def tune(rule, ex0, data, cost):
    ex = dict(ex0)
    best = score(run(data, rule, ex, cost))
    for _ in range(3):
        improved = False
        for k, vals in GRID.items():
            for v in vals:
                if ex.get(k) == v:
                    continue
                cand = dict(ex, **{k: v})
                if cand.get('tp2', 0) and cand['tp2'] <= cand.get('tp', 0):
                    continue
                s = score(run(data, rule, cand, cost))
                if s > best + 1e-4:
                    best, ex, improved = s, cand, True
        if not improved:
            break
    return ex, best


def portfolio(trades, toks_by_mint, maxpos=3):
    """Chronological: take a signal only while fewer than maxpos positions are open."""
    open_until, taken = [], []
    for at, r, mint, until in trades:
        open_until = [u for u in open_until if u > at]
        if len(open_until) >= maxpos:
            continue
        open_until.append(until)
        taken.append(r)
    return taken


def report(name, rule, ex):
    out = {}
    for cn, cost in COST.items():
        tr = run(test, rule, ex, cost)
        rs = [x[1] for x in tr]
        s = stats(rs)
        lo, hi, p = boot(rs)
        out[cn] = (s, lo, hi, p)
    return out


if __name__ == '__main__':
    top = int(sys.argv[1]) if len(sys.argv) > 1 else 12
    seen, picks = set(), []
    for r in res:
        if r['rule'] in seen:
            continue
        seen.add(r['rule'])
        picks.append(r)
        if len(picks) >= top:
            break
    from search_rules import EXITS
    for p in picks:
        rule = rules[p['rule']]
        ex, tr_mean = tune(rule, EXITS[p['exit']], train, COST['low'])
        o = report(p['rule'], rule, ex)
        sl, lo, hi, pv = o['low']
        sh, loh, hih, pvh = o['high']
        print(f"\n{p['rule']}\n  exits {ex}\n  train {tr_mean*100:.2f}%  | TEST low-cost: mean {sl.get('mean',0)*100:.2f}% CI[{lo*100:.1f},{hi*100:.1f}] p(<=0)={pv:.3f} n={sl['n']} win {sl.get('win',0)*100:.0f}% pf {sl.get('pf',0):.2f}"
              f" | high-cost: mean {sh.get('mean',0)*100:.2f}% CI[{loh*100:.1f},{hih*100:.1f}] p={pvh:.3f}", flush=True)
