"""
Deployable version of the learned entry filter.
- Features: only what DexScreener reports for a pair (price change 5m/1h/6h/24h, volume 5m/1h/6h/24h, market cap,
  pool age), so the app can compute the same numbers live.
- Decision points every 10 minutes from 30 min to 24 h after graduation (like the app re-checking a watched token);
  one trade per token, at the first check where the model fires.
- Walk-forward: for each day d, train on every token that graduated before day d (and whose label window ended
  before day d started), test on day d. Threshold = fixed train quantile chosen in advance.
"""
import math, sys, time
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from bt import load, simulate, stats, boot

EXIT = dict(stop=0.15, tp=0.3, tpf=1.0, tact=0, tdist=0, hold=60)
COSTS = {
    'low': dict(slip=0.010, fee=0.005, alpha=0.5, wick=0.5),     # ~3% round trip
    'mid': dict(slip=0.0135, fee=0.005, alpha=0.75, wick=0.3),   # ~3.7%: measured Jupiter round trip + fees
    'high': dict(slip=0.025, fee=0.0075, alpha=1.0, wick=0.1),   # ~6.5%
}
FEATS = ['age_h', 'r5', 'r1h', 'r6h', 'r24h', 'lv5', 'lv1h', 'lv6h', 'lv24h', 'lmcap', 'turn1h', 'turn5', 'vshare5', 'vshare1h']
STEP, AMIN, AMAX = 10, 30, 1440


import os
RICH = os.environ.get('RICH') == '1'
def rich(tk, i):
    t, c = tk['t'], tk['c']
    T = tk['end'][i]
    lo = np.searchsorted(t, T - 3600, side='left')
    lr = np.diff(np.log(c[max(lo - 1, 0):i + 1])) if i > lo else np.zeros(1)
    ath_i = int(np.argmax(tk['h'][:i + 1]))
    return [tk['r15'][i], tk['r3h'][i], math.log1p(tk['v15'][i]), tk['dd'][i], (T - tk['end'][ath_i]) / 3600,
            float(i - lo + 1), float(lr.std()) if len(lr) > 1 else 0.0, float(np.mean(tk['green'][lo:i + 1])),
            math.log1p(tk['v1h'][i]) - math.log1p(tk['v6h'][i] / 6), float((T // 3600) % 24)]

def feats(tk, i):
    return feats0(tk, i) + (rich(tk, i) if RICH else [])

def feats0(tk, i):
    mc = max(tk['mcap'][i], 1.0)
    v5, v1, v6, v24 = tk['v5'][i], tk['v1h'][i], tk['v6h'][i], tk['v24h'][i]
    return [tk['age'][i] / 60, tk['r5'][i], tk['r1h'][i], tk['r6h'][i], tk['r24h'][i],
            math.log1p(v5), math.log1p(v1), math.log1p(v6), math.log1p(v24), math.log(mc),
            v1 / mc, v5 / mc, v5 / (v1 + 1), v1 / (v6 + 1)]


def build(toks):
    rows = []  # (token index, decision time, features, {cost: return})
    for ti, tk in enumerate(toks):
        last = -1
        for a in range(AMIN, AMAX + 1, STEP):
            i = int(np.searchsorted(tk['age'], a, side='right')) - 1  # latest candle closed by age a
            if i < 0 or i == last or i >= len(tk['t']) - 1:
                continue
            if a - tk['age'][i] > 15:  # nothing traded for 15+ minutes: DexScreener would show a dead pair
                continue
            if tk['mcap'][i] < 15e3:
                continue
            last = i
            rs = {k: simulate(tk, i, EXIT, c) for k, c in COSTS.items()}
            if rs['low'] is None:
                continue
            rows.append((ti, tk['end'][i], feats(tk, i), rs))
    return rows


def add_v24(toks):
    for tk in toks:
        cumv = np.concatenate([[0.0], np.cumsum(tk['v'])])
        j = np.searchsorted(tk['end'], tk['end'] - 86400, side='right')
        tk['v24h'] = cumv[np.arange(len(tk['t'])) + 1] - cumv[j]


def first_fire(rows, mask, key):
    seen, out = set(), []
    for (ti, T, f, rs), m in zip(rows, mask):
        if m and ti not in seen:
            seen.add(ti)
            out.append(rs[key])
    return out


def model(kind):
    if kind == 'gbm':
        return HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=200, min_samples_leaf=40, l2_regularization=1.0, random_state=0)
    return None


if __name__ == '__main__':
    Q = float(sys.argv[1]) if len(sys.argv) > 1 else 0.95
    toks, _ = load()
    toks.sort(key=lambda t: t['at'])
    add_v24(toks)
    rows = build(toks)
    print('tokens', len(toks), 'decision rows', len(rows))
    X = np.array([r[2] for r in rows]); T = np.array([r[1] for r in rows])
    y = np.array([r[3]['low'] > 0.05 for r in rows]).astype(int)
    tok_at = np.array([toks[r[0]]['at'] for r in rows])
    day0 = min(t['at'] for t in toks)
    days = int((max(t['at'] for t in toks) - day0) // 86400) + 1
    for kind in ('gbm', 'logit'):
        res = {k: [] for k in COSTS}
        per_day = []
        for d in range(3, days):
            start, end = day0 + d * 86400, day0 + (d + 1) * 86400
            # Train: decisions whose 60-min outcome was known before the test day began.
            tr = T + EXIT['hold'] * 60 + 3600 < start
            te = (tok_at >= start) & (tok_at < end)
            if tr.sum() < 500 or te.sum() < 50:
                continue
            if kind == 'gbm':
                m = model('gbm').fit(X[tr], y[tr]); p = m.predict_proba(X)[:, 1]
            else:
                sc = StandardScaler().fit(X[tr]); m = LogisticRegression(C=0.3, max_iter=3000).fit(sc.transform(X[tr]), y[tr]); p = m.predict_proba(sc.transform(X))[:, 1]
            th = np.quantile(p[tr], Q)
            sel = [r for r, k in zip(rows, te) if k]
            msk = p[te] >= th
            day_r = {k: first_fire(sel, msk, k) for k in COSTS}
            for k in COSTS:
                res[k] += day_r[k]
            per_day.append((d, len(day_r['low']), np.mean(day_r['low']) if day_r['low'] else float('nan'), np.mean(day_r['mid']) if day_r['mid'] else float('nan')))
        print(f'\n{kind}  threshold q{Q}  walk-forward days tested: {len(per_day)}')
        for d, n, ml, mm in per_day:
            print(f'   day {d}: n {n:3d}  low {ml*100:6.2f}%  mid {mm*100:6.2f}%')
        for k in COSTS:
            s = stats(res[k]); lo, hi, pv = boot(res[k])
            print(f"   ALL {k:4s}: mean {s['mean']*100:6.2f}%  CI[{lo*100:.1f},{hi*100:.1f}]  p(<=0) {pv:.3f}  n {s['n']}  win {s['win']*100:.0f}%  pf {s['pf']:.2f}  median {s['med']*100:.1f}%")
