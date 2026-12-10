"""
Trend following on liquid Solana-tradable tokens (research only).

Long/flat: hold the token while the signal is on, otherwise hold the base (USDC, or SOL for the X/SOL variant).
Signals use closes up to the decision candle; trades fill at the next candle's open, minus a cost per side.

Honest split: parameters are picked on 2020-08..2023-12 using only the assets that existed then
(SOL, BTC, ETH, RAY, HNT); the chosen ones are then scored once on 2024-01..now on every asset.
"""
import json, math, os, sys
import numpy as np

D = os.path.dirname(os.path.abspath(__file__))
IV = os.environ.get('IV', '1d')
BARS_PER_YEAR = {'1d': 365, '4h': 365 * 6}[IV]
SPLIT = 1704067200000  # 2024-01-01
COST = {'SOL': 0.001, 'BTC': 0.0015, 'ETH': 0.0015}  # per side, else DEFAULT
DEFAULT_COST = 0.003


def load(sym):
    f = os.path.join(D, 'bn', f'{sym}_{IV}.json')
    if not os.path.exists(f):
        return None
    a = np.array(json.load(open(f)), dtype=float)
    return a if len(a) > 50 else None


def sma(x, n):
    c = np.cumsum(np.insert(x, 0, 0.0))
    out = np.full(len(x), np.nan)
    out[n - 1:] = (c[n:] - c[:-n]) / n
    return out


def rolling_max(x, n):
    out = np.full(len(x), np.nan)
    for i in range(n - 1, len(x)):
        out[i] = x[i - n + 1:i + 1].max()
    return out


def rolling_min(x, n):
    out = np.full(len(x), np.nan)
    for i in range(n - 1, len(x)):
        out[i] = x[i - n + 1:i + 1].min()
    return out


def signal(close, high, low, kind, a, b):
    """1 = hold, 0 = flat, decided at each close."""
    n = len(close)
    s = np.zeros(n)
    if kind == 'sma':          # close above its a-bar average
        m = sma(close, a)
        s = (close > m).astype(float)
        s[np.isnan(m)] = 0
    elif kind == 'cross':      # fast a-bar average above slow b-bar average
        f, sl = sma(close, a), sma(close, b)
        s = (f > sl).astype(float)
        s[np.isnan(sl)] = 0
    elif kind == 'donchian':   # enter on an a-bar high, exit on a b-bar low
        hi, lo = rolling_max(high, a), rolling_min(low, b)
        on = False
        for i in range(1, n):
            if not on and not np.isnan(hi[i - 1]) and close[i] > hi[i - 1]:
                on = True
            elif on and not np.isnan(lo[i - 1]) and close[i] < lo[i - 1]:
                on = False
            s[i] = 1.0 if on else 0.0
    elif kind == 'mom':        # a-bar return above zero
        r = np.full(n, np.nan)
        r[a:] = close[a:] / close[:-a] - 1
        s = (r > 0).astype(float)
        s[np.isnan(r)] = 0
    return s


def backtest(t, o, c, sig, cost):
    """Per-bar strategy returns. Position for bar i+1 (open to open) = signal at close i, filled at open i+1."""
    n = len(c)
    pos = np.zeros(n)
    pos[1:] = sig[:-1]  # position held from open[i]
    # Return from open[i] to open[i+1]; last bar uses close.
    nxt = np.append(o[1:], c[-1])
    r_asset = nxt / o - 1
    trades = np.abs(np.diff(np.insert(pos, 0, 0)))
    ret = pos * r_asset - trades * cost
    return ret, pos, r_asset, int(trades.sum())


def stats(ret, bars_per_year=BARS_PER_YEAR):
    if len(ret) == 0:
        return dict(cagr=0, sharpe=0, mdd=0, t=0, n=0)
    eq = np.cumprod(1 + ret)
    yrs = len(ret) / bars_per_year
    cagr = eq[-1] ** (1 / yrs) - 1 if yrs > 0 and eq[-1] > 0 else -1
    sd = ret.std()
    sharpe = ret.mean() / sd * math.sqrt(bars_per_year) if sd > 0 else 0
    peak = np.maximum.accumulate(eq)
    mdd = (eq / peak - 1).min()
    t = ret.mean() / (sd / math.sqrt(len(ret))) if sd > 0 else 0
    return dict(cagr=cagr, sharpe=sharpe, mdd=mdd, t=t, n=len(ret), total=eq[-1] - 1)


ASSETS = 'SOL BTC ETH JUP BONK WIF JTO PYTH RAY W RENDER BOME PNUT ACT PENGU TRUMP TNSR IO KMNO ME ORCA HNT'.split()
TRAIN_ASSETS = ['SOL', 'BTC', 'ETH', 'RAY', 'HNT']
GRID = [('sma', a, 0) for a in (10, 20, 30, 50, 100, 150, 200)] + \
       [('cross', a, b) for a, b in ((5, 20), (10, 30), (10, 50), (20, 50), (20, 100), (50, 200))] + \
       [('donchian', a, b) for a, b in ((20, 10), (30, 15), (50, 20), (55, 20), (100, 50))] + \
       [('mom', a, 0) for a in (10, 20, 30, 60, 90)]
if IV == '4h':
    GRID = [(k, a * 6, b * 6) for k, a, b in GRID]


def run_asset(sym, params, period, base='USD'):
    a = load(sym)
    if a is None:
        return None
    t, o, h, l, c = a[:, 0], a[:, 1], a[:, 2], a[:, 3], a[:, 4]
    if base == 'SOL':
        s = load('SOL')
        ix = np.searchsorted(s[:, 0], t)
        ok = (ix < len(s)) & (s[np.minimum(ix, len(s) - 1), 0] == t)
        t, o, h, l, c = t[ok], o[ok], h[ok], l[ok], c[ok]
        so, sc, sh, sl = s[ix[ok], 1], s[ix[ok], 4], s[ix[ok], 2], s[ix[ok], 3]
        o, c, h, l = o / so, c / sc, h / sl, l / sh  # rough high/low in SOL
    sig = signal(c, h, l, *params)
    cost = COST.get(sym, DEFAULT_COST) * (2 if base == 'SOL' and sym != 'SOL' else 1)
    ret, pos, r_asset, _ = backtest(t, o, c, sig, cost)
    m = (t >= period[0]) & (t < period[1])
    # Trades counted inside the period only.
    trades = int(np.abs(np.diff(np.insert(pos[m], 0, pos[m][0] if m.any() else 0))).sum())
    return dict(ret=ret[m], bh=r_asset[m], t=t[m], exposure=pos[m].mean() if m.any() else 0, trades=trades)


def portfolio(params, assets, period, base='USD'):
    """Equal weight across assets that have data that day (daily-rebalanced sleeves)."""
    per = {}
    for sym in assets:
        r = run_asset(sym, params, period, base)
        if r is not None and len(r['ret']):
            per[sym] = r
    if not per:
        return None, per
    times = sorted(set().union(*[set(v['t'].tolist()) for v in per.values()]))
    idx = {x: i for i, x in enumerate(times)}
    tot, cnt, bh = np.zeros(len(times)), np.zeros(len(times)), np.zeros(len(times))
    for v in per.values():
        ii = np.array([idx[x] for x in v['t']])
        tot[ii] += v['ret']
        bh[ii] += v['bh']
        cnt[ii] += 1
    ok = cnt > 0
    return dict(ret=tot[ok] / cnt[ok], bh=bh[ok] / cnt[ok]), per


if __name__ == '__main__':
    base = os.environ.get('BASE', 'USD')
    train = (0, SPLIT)
    test = (SPLIT, 1e15)
    assets = [a for a in ASSETS if not (base == 'SOL' and a == 'SOL')]
    tr_assets = [a for a in TRAIN_ASSETS if not (base == 'SOL' and a == 'SOL')]
    rows = []
    for p in GRID:
        pf, _ = portfolio(p, tr_assets, train, base)
        st = stats(pf['ret'])
        rows.append((st['sharpe'], p, st))
    rows.sort(key=lambda r: -r[0])
    print(f'== {IV} base {base}  TRAIN 2020-2023 on {tr_assets}')
    for sh, p, st in rows[:8]:
        print(f'  {p}: sharpe {sh:.2f} cagr {st["cagr"]*100:.0f}% mdd {st["mdd"]*100:.0f}% t {st["t"]:.2f}')
    pf, _ = portfolio(GRID[0], tr_assets, train, base)
    b = stats(pf['bh']); print(f'  buy&hold train: sharpe {b["sharpe"]:.2f} cagr {b["cagr"]*100:.0f}% mdd {b["mdd"]*100:.0f}%')
    print(f'== TEST 2024-now on {len(assets)} assets (top 3 train params, scored once)')
    for sh, p, _ in rows[:3]:
        pf, per = portfolio(p, assets, test, base)
        st = stats(pf['ret']); b = stats(pf['bh'])
        print(f'  {p}: sharpe {st["sharpe"]:.2f} cagr {st["cagr"]*100:.1f}% total {st["total"]*100:.0f}% mdd {st["mdd"]*100:.0f}% t {st["t"]:.2f}'
              f' | buy&hold sharpe {b["sharpe"]:.2f} total {b["total"]*100:.0f}% mdd {b["mdd"]*100:.0f}%')
        line = []
        for sym, v in per.items():
            s1 = stats(v['ret']); s2 = stats(v['bh'])
            line.append(f'{sym}:{s1["total"]*100:+.0f}/{s2["total"]*100:+.0f}')
        print('     per asset (strategy/buy&hold total %):', ' '.join(line))
