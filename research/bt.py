"""
Strategy research backtester (not part of the app).

Universe: every pump.fun graduation in the collected window (dead tokens included), 5-minute OHLCV in USD.
Decisions happen at a candle's close using only data up to then; fills at the next trade (next candle's open,
or the last close if nobody traded). Intrabar: a candle that touches both the stop and the target is a loss.
"""
import glob, json, math, os, random
import numpy as np

D = os.path.dirname(os.path.abspath(__file__))
BAR = int(os.environ.get('BAR', '300'))
SRC = os.environ.get('SRC', 'jup')


def load():
    toks, empty = [], 0
    for f in glob.glob(os.path.join(D, SRC, '*.json')):
        d = json.load(open(f))
        # Only trading after graduation (Jupiter also has the bonding-curve candles before it).
        # 5-minute candles: drop the one containing graduation (it mixes in bonding-curve trades minutes earlier).
        o = [r for r in (d.get('ohlcv') or []) if (r[0] >= d['at'] if BAR >= 300 else r[0] + BAR > d['at'])]
        if len(o) < 6:
            empty += 1
            continue
        a = np.array(sorted(o, key=lambda r: r[0]), dtype=float)
        a = a[a[:, 4] > 0]
        if len(a) < 6:
            empty += 1
            continue
        toks.append(feat(d['mint'], d['at'], a))
    toks.sort(key=lambda t: t['at'])
    return toks, empty


def feat(mint, at, a):
    t, o, h, l, c, v = (a[:, k] for k in range(6))
    end = t + BAR
    cumv = np.concatenate([[0.0], np.cumsum(v)])
    p0 = o[0]

    def close_ago(sec):
        j = np.searchsorted(end, end - sec, side='right') - 1  # last candle closed by T - sec
        return np.where(j >= 0, c[np.maximum(j, 0)], p0), j

    def vol_win(sec):
        j = np.searchsorted(end, end - sec, side='right')  # first candle inside the window
        return cumv[np.arange(len(t)) + 1] - cumv[j]

    c5, _ = close_ago(300)
    c15, _ = close_ago(900)
    c1h, _ = close_ago(3600)
    c3h, _ = close_ago(3 * 3600)
    c6h, _ = close_ago(6 * 3600)
    c24h, _ = close_ago(24 * 3600)
    ath = np.maximum.accumulate(h)
    ath_prev = np.concatenate([[p0], ath[:-1]])
    # Highest high over the previous N hours, excluding the current candle.
    def hi_prev(sec):
        out = np.empty(len(t))
        for i in range(len(t)):
            j = np.searchsorted(t, t[i] - sec, side='left')
            out[i] = h[j:i].max() if i > j else p0
        return out
    return dict(
        mint=mint, at=at, t=t, o=o, h=h, l=l, c=c, v=v, end=end,
        age=(end - at) / 60.0,
        r5=c / c5 - 1, r15=c / c15 - 1, r1h=c / c1h - 1, r3h=c / c3h - 1, r6h=c / c6h - 1, r24h=c / c24h - 1,
        rg=c / p0 - 1,
        v5=v, v1h=vol_win(3600), v15=vol_win(900), v6h=vol_win(6 * 3600),
        ath=ath, dd=c / ath - 1, newhigh=c > ath_prev,
        hi3h=hi_prev(3 * 3600), hi1h=hi_prev(3600),
        mcap=c * 1e9,
        green=c > o,
    )


# ---------------- exits ----------------

def simulate(tk, i, ex, cost):
    """Return per-unit return of one trade entered after candle i closes, or None when there is no next trade."""
    t, o, h, l, c = tk['t'], tk['o'], tk['h'], tk['l'], tk['c']
    n = len(t)
    T = tk['end'][i]
    if i + 1 >= n:
        return None
    if t[i + 1] == T:
        px, j0 = o[i + 1], i + 1
    else:
        px, j0 = c[i], i + 1  # nobody traded since the signal: the pool still sits at the last close
    s, fee, alpha = cost['slip'], cost['fee'], cost['alpha']
    buy = px * (1 + s)
    pos, got, txs = 1.0, 0.0, 2
    peak = px
    tp_done = False
    stop = px * (1 - ex['stop'])
    deadline = T + ex['hold'] * 60

    def sell(price, frac):
        nonlocal pos, got
        got += frac * price * (1 - s) / buy
        pos -= frac

    wick = cost.get('wick', 0.5)
    # A brief spike can be missed between price checks: believe at most `wick` above the candle body.
    hh = np.minimum(h, np.maximum(o, c) * (1 + wick))
    j = j0
    last = px
    while j < n and pos > 1e-9:
        if t[j] >= deadline:
            sell(last, pos)  # the price at the deadline is the last trade before it
            break
        trail = peak * (1 - ex['tdist']) if ex['tact'] > 0 and peak >= px * (1 + ex['tact']) else 0.0
        eff = max(stop, trail)
        if o[j] <= eff:  # gapped through: sold right after the open
            sell(o[j] - alpha * 0.25 * (o[j] - l[j]), pos)
            break
        if l[j] <= eff:  # pessimistic: the stop fills before any target in the same candle
            sell(eff - alpha * (eff - l[j]), pos)
            break
        if not tp_done and ex['tp'] > 0 and hh[j] >= px * (1 + ex['tp']):
            frac = min(pos, ex['tpf'])
            sell(px * (1 + ex['tp']), frac)
            tp_done = True
            txs += 1 if pos > 1e-9 else 0
            if ex.get('be'):
                stop = max(stop, px)
            if pos > 1e-9 and ex.get('tp2', 0) > 0 and hh[j] >= px * (1 + ex['tp2']):
                sell(px * (1 + ex['tp2']), pos)
        elif tp_done and pos > 1e-9 and ex.get('tp2', 0) > 0 and hh[j] >= px * (1 + ex['tp2']):
            sell(px * (1 + ex['tp2']), pos)
        peak = max(peak, hh[j])
        last = c[j]
        j += 1
    if pos > 1e-9:
        sell(last, pos)  # data ends (dead token or end of window): sell at the last price
    return got - 1 - fee * txs


# ---------------- entries ----------------

def first_signal(tk, rule):
    m = rule['mask'](tk)
    m &= (tk['age'] >= rule.get('amin', 0)) & (tk['age'] <= rule.get('amax', 1e9))
    idx = np.flatnonzero(m)
    return int(idx[0]) if len(idx) else None


def signals(toks, rule):
    out = []
    for tk in toks:
        i = first_signal(tk, rule)
        if i is not None:
            out.append((tk, i))
    return out


def run_sig(sigs, ex, cost):
    out = []
    for tk, i in sigs:
        r = simulate(tk, i, ex, cost)
        if r is not None:
            out.append((tk['end'][i], r, tk['mint']))
    out.sort()
    return out


_cache = {}
def run(toks, rule, ex, cost):
    """Trades as (entry time, return, mint), one per token at its first signal."""
    key = (id(toks), rule['name'])
    if key not in _cache:
        _cache[key] = signals(toks, rule)
    return run_sig(_cache[key], ex, cost)


def stats(rs):
    rs = np.asarray(rs, dtype=float)
    n = len(rs)
    if n == 0:
        return dict(n=0)
    w = rs[rs > 0].sum()
    lo = -rs[rs < 0].sum()
    return dict(n=n, mean=rs.mean(), med=float(np.median(rs)), win=(rs > 0).mean(), pf=w / lo if lo > 0 else float('inf'),
                tot=rs.sum(), t=rs.mean() / (rs.std(ddof=1) / math.sqrt(n)) if n > 2 and rs.std() > 0 else 0)


def boot(rs, k=4000, seed=1):
    rs = np.asarray(rs, dtype=float)
    if len(rs) < 5:
        return (float('nan'), float('nan'), float('nan'))
    rng = np.random.default_rng(seed)
    means = rng.choice(rs, size=(k, len(rs)), replace=True).mean(axis=1)
    return float(np.percentile(means, 2.5)), float(np.percentile(means, 97.5)), float((means <= 0).mean())


COST = {
    'low': dict(slip=0.010, fee=0.005, alpha=0.5, wick=0.5),   # ~3% round trip
    'high': dict(slip=0.025, fee=0.0075, alpha=1.0, wick=0.1),  # ~6.5% round trip, stops fill at the candle's low, wicks barely count
}
