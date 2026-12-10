"""
Late bonding curve study (research only): buy a pump.fun token once its curve is X% sold, sell after it graduates.

Pump.fun curve: virtual reserves 30 SOL / 1,073,000,000 tokens at launch, 793,100,000 tokens for sale.
Price (SOL per token) = vSol / vTok with vSol * vTok = k, so progress follows from the price alone:
  vTok = sqrt(k / P),  progress = (1.073e9 - vTok) / 793.1e6.
"""
import glob, json, math, os, sys
from datetime import datetime
import numpy as np

# A cohort's data lives in its own folder: COHORT=data/A python3 ...  (default: this folder)
D = os.path.abspath(os.environ.get('COHORT') or os.path.dirname(os.path.abspath(__file__)))
K = 30 * 1.073e9
V0, SALE = 1.073e9, 793.1e6
P_FINAL = (K / (V0 - SALE)) / (V0 - SALE)  # SOL per token at 100%

sol = np.array(json.load(open(os.path.join(D, 'sol1m.json'))), dtype=float)
WINDOW = (0, 1e12)
QUOTES = json.load(open(os.path.join(D, 'quotes.json'))) if os.path.exists(os.path.join(D, 'quotes.json')) else {}


def sol_at(t):
    i = np.searchsorted(sol[:, 0], t, side='right') - 1
    return sol[np.clip(i, 0, len(sol) - 1), 1]


def progress(p_sol):
    vt = np.sqrt(K / np.maximum(p_sol, 1e-15))
    return (V0 - vt) / SALE


def iso(s):
    return datetime.fromisoformat(s.replace('Z', '+00:00')).timestamp() if s else None


def load():
    info = json.load(open(os.path.join(D, 'cohort_info.json')))
    mints = json.load(open(os.path.join(D, 'create_mints.json')))
    sigs = json.load(open(os.path.join(D, 'create_sigs.json')))
    global WINDOW
    WINDOW = (min(x[1] for x in sigs) - 60, max(x[1] for x in sigs) + 60)
    pump = [v['mint'] for v in mints.values() if v and v['mint'] and (info.get(v['mint']) or {}).get('launchpad') == 'pump.fun']
    toks = []
    for f in glob.glob(os.path.join(D, 'c1m', '*.json')):
        d = json.load(open(f))
        if (d['info'] or {}).get('launchpad') != 'pump.fun' or not d['ohlcv']:
            continue
        a = np.array(sorted(d['ohlcv']), dtype=float)
        s = sol_at(a[:, 0])
        px = a[:, 1:5] / s[:, None] / 1e0  # USD -> SOL per token (Jupiter price is per whole token)
        grad = iso(d['info'].get('graduatedAt'))
        q = QUOTES.get(d['mint'])
        if not q or not any(x['quote'] == 'So11111111111111111111111111111111111111112' and x['dex'] in ('pump.fun', 'swap.pump.fun') for x in q):
            continue  # only SOL-quoted pump.fun curves follow the SOL curve formula
        created = iso((d['info'] or {}).get('createdAt'))
        if not created or not (WINDOW[0] <= created <= WINDOW[1]):
            continue  # the create transaction's other mint, or a token not launched in this window
        toks.append(dict(mint=d['mint'], at=created, t=a[:, 0], o=px[:, 0], h=px[:, 1], l=px[:, 2], c=px[:, 3], v=a[:, 5], grad=grad))
    return toks, len(pump)


def check_curve(toks):
    """Sanity: the last curve price before graduation should be the curve's final price."""
    r = []
    for tk in toks:
        if not tk['grad']:
            continue
        pre = tk['t'] + 60 <= tk['grad']
        if pre.sum() < 2:
            continue
        r.append(tk["c"][pre][-1] / P_FINAL)
    r = np.array(r)
    print(f'final-price check: last curve close / theoretical final, n={len(r)}: pctiles {np.round(np.percentile(r, [10, 25, 50, 75, 90]), 3)}')


COSTS = {
    'low': dict(buy=0.02, sell=0.02),    # curve fee ~1.25% + slippage; AMM fee + slippage
    'high': dict(buy=0.04, sell=0.04),
}


def simulate(tk, X, exit_delay=1, stop=0.25, max_wait=60, cost=COSTS['low']):
    """None if it never qualifies (or graduated before we could buy). Else (ret, graduated, minutes held)."""
    unit = P_FINAL  # SOL per whole token
    prog = progress(tk['c'])  # progress at each close
    t, o, c, l = tk['t'], tk['o'], tk['c'], tk['l']
    grad = tk['grad']
    hit = np.where(prog >= X)[0]
    if len(hit) == 0:
        return None
    i = hit[0]
    # Seen at the close of candle i (it ends at t[i] + 60); buy at the next candle's open.
    j = i + 1
    if j >= len(t):
        return None
    if grad and t[j] >= grad:
        return 'missed'
    if prog[i] >= 0.995:
        return 'missed'  # already done: nothing left to buy on the curve
    entry = o[j] * (1 + cost['buy'])
    # Walk forward: stop on the curve, or sell after graduation.
    for k in range(j, len(t)):
        if grad and t[k] >= grad + exit_delay * 60:
            exit_px = o[k]
            return (exit_px * (1 - cost['sell']) / entry - 1, True, (t[k] - t[j]) / 60)
        if not grad or t[k] + 60 <= grad:
            if l[k] <= o[j] * (1 - stop):
                exit_px = min(o[j] * (1 - stop), o[k])  # gap-through fills at the open
                return (exit_px * (1 - cost['sell']) / entry - 1, False, (t[k] - t[j]) / 60)
            if (t[k] - t[j]) / 60 >= max_wait and not (grad and grad - t[k] < 120):
                return (c[k] * (1 - cost['sell']) / entry - 1, False, (t[k] - t[j]) / 60)
    return (c[-1] * (1 - cost['sell']) / entry - 1, bool(grad), (t[-1] - t[j]) / 60)


def boot(x, n=4000, seed=1):
    rng = np.random.default_rng(seed)
    m = np.array([rng.choice(x, len(x)).mean() for _ in range(n)])
    return np.percentile(m, [2.5, 97.5]), (m <= 0).mean()


if __name__ == '__main__':
    toks, n_pump = load()
    print(f'pump.fun launches sampled {n_pump}, with charts {len(toks)}, graduated {sum(1 for t in toks if t["grad"])}')
    check_curve(toks)
    # Reach and completion rates by progress.
    unit = P_FINAL
    for X in (0.5, 0.7, 0.8, 0.9, 0.95):
        reached = [tk for tk in toks if (progress(tk['c']) >= X).any()]
        g = sum(1 for tk in reached if tk['grad'])
        print(f'  reached {int(X*100)}% (by candle close): {len(reached)}  graduated {g} ({g / max(1, len(reached)) * 100:.0f}%)')
