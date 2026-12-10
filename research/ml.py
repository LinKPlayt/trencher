"""
Learned entry filter: at fixed ages after graduation, features from the candles so far (plus market context:
how recent graduations are doing). Label = return of a trade with fixed exits. Train on the first 60% of tokens by
graduation time, pick a score threshold on the train part only, report the held-out 40% once.
"""
import sys, math
import numpy as np
from sklearn.ensemble import HistGradientBoostingClassifier
from sklearn.linear_model import LogisticRegression
from sklearn.preprocessing import StandardScaler
from bt import load, simulate, stats, boot, COST
from search_rules import EXITS

AGES = [30, 45, 60, 90, 120, 180, 240, 360, 480, 720, 1080, 1440]
toks, empty = load()
toks.sort(key=lambda t: t['at'])
print('tokens', len(toks))

# Market context: for each token, the 1-hour-after-graduation multiple (known 60 min after its graduation).
ctx_t = np.array([t['at'] + 3600 for t in toks])
def m60(tk):
    j = np.searchsorted(tk['age'], 60, side='right') - 1
    return tk['c'][max(j, 0)] / tk['c'][0]
ctx_v = np.array([m60(t) for t in toks])
order = np.argsort(ctx_t); ctx_t, ctx_v = ctx_t[order], ctx_v[order]
grad_t = np.array(sorted(t['at'] for t in toks))

FEATS = ['age', 'r5', 'r15', 'r1h', 'r3h', 'r6h', 'rg', 'lv5', 'lv15', 'lv1h', 'lv6h', 'lmcap', 'dd', 'since_ath',
         'act1h', 'vol1h', 'green1h', 'hour', 'mkt_m60', 'mkt_n6h', 'vtrend']

def features(tk, i):
    t, c, v = tk['t'], tk['c'], tk['v']
    T = tk['end'][i]
    lo = np.searchsorted(t, T - 3600, side='left')
    lr = np.diff(np.log(c[max(lo - 1, 0):i + 1])) if i > lo else np.zeros(1)
    k = np.searchsorted(ctx_t, T, side='right')
    recent = ctx_v[max(0, k - 30):k]
    n6 = np.searchsorted(grad_t, T) - np.searchsorted(grad_t, T - 6 * 3600)
    ath_i = int(np.argmax(tk['h'][:i + 1]))
    return [tk['age'][i], tk['r5'][i], tk['r15'][i], tk['r1h'][i], tk['r3h'][i], tk['r6h'][i], tk['rg'][i],
            math.log1p(tk['v5'][i]), math.log1p(tk['v15'][i]), math.log1p(tk['v1h'][i]), math.log1p(tk['v6h'][i]),
            math.log(max(tk['mcap'][i], 1)), tk['dd'][i], (T - tk['end'][ath_i]) / 3600,
            (i - lo + 1), float(lr.std()) if len(lr) > 1 else 0.0, float(np.mean(tk['green'][lo:i + 1])),
            (T // 3600) % 24, float(np.median(recent)) if len(recent) else 1.0, n6,
            math.log1p(tk['v1h'][i]) - math.log1p(tk['v6h'][i] / 6)]

def dataset(toks, ex, cost):
    X, y, meta = [], [], []
    for ti, tk in enumerate(toks):
        for a in AGES:
            i = np.searchsorted(tk['age'], a, side='left')
            if i >= len(tk['t']) - 1 or tk['age'][i] > a + 15:
                continue  # no trading around that age
            if tk['mcap'][i] < 15e3:  # far below what passes the app's $10k liquidity filter
                continue
            r = simulate(tk, i, ex, cost)
            if r is None:
                continue
            X.append(features(tk, i)); y.append(r); meta.append((ti, a, tk['end'][i]))
    return np.array(X, float), np.array(y, float), meta

def first_per_token(meta, mask, y):
    """One trade per token: its first age where the model fires."""
    seen, rs = set(), []
    for (ti, a, T), m, r in zip(meta, mask, y):
        if m and ti not in seen:
            seen.add(ti); rs.append(r)
    return rs

if __name__ == '__main__':
    exn = sys.argv[1] if len(sys.argv) > 1 else 'std'
    ex = EXITS[exn]
    cut = int(len(toks) * 0.6)
    Xa, ya, ma = dataset(toks, ex, COST['low'])
    _, yh, _ = dataset(toks, ex, COST['high'])
    tr = np.array([m[0] < cut for m in ma]); te = ~tr
    print(f'exit {exn}: samples train {tr.sum()} test {te.sum()}  mean return all samples: train {ya[tr].mean()*100:.2f}% test {ya[te].mean()*100:.2f}%')
    lab = (ya > 0.05).astype(int)
    models = {
        'gbm': HistGradientBoostingClassifier(max_depth=3, learning_rate=0.05, max_iter=200, min_samples_leaf=40, l2_regularization=1.0, random_state=0),
        'logit': None,
    }
    for name, mdl in models.items():
        if name == 'logit':
            sc = StandardScaler().fit(Xa[tr]); mdl = LogisticRegression(C=0.3, max_iter=2000).fit(sc.transform(Xa[tr]), lab[tr])
            p = mdl.predict_proba(sc.transform(Xa))[:, 1]
        else:
            mdl.fit(Xa[tr], lab[tr]); p = mdl.predict_proba(Xa)[:, 1]
        # Threshold chosen on TRAIN only (in-sample: optimistic; that's why test is the number that counts).
        best = None
        for q in (0.5, 0.7, 0.8, 0.9, 0.95):
            th = np.quantile(p[tr], q)
            rs = first_per_token([m for m, k in zip(ma, tr) if k], p[tr] >= th, ya[tr])
            if len(rs) >= 30 and (best is None or np.mean(rs) > best[1]):
                best = (th, np.mean(rs), q, len(rs))
        th = best[0]
        rs = first_per_token([m for m, k in zip(ma, te) if k], p[te] >= th, ya[te])
        rh = first_per_token([m for m, k in zip(ma, te) if k], p[te] >= th, yh[te])
        s = stats(rs); lo, hi, pv = boot(rs); sh = stats(rh); loh, hih, pvh = boot(rh)
        print(f"  {name}: threshold q{best[2]} (train mean {best[1]*100:.2f}%, n {best[3]}) -> TEST low {s['mean']*100:.2f}% CI[{lo*100:.1f},{hi*100:.1f}] p={pv:.3f} n={s['n']} win {s['win']*100:.0f}%"
              f" | high {sh['mean']*100:.2f}% CI[{loh*100:.1f},{hih*100:.1f}]")
        if name == 'gbm':
            # which features carry the signal (permutation-free proxy: correlation of feature with score on test)
            cors = [(FEATS[j], np.corrcoef(Xa[te][:, j], p[te])[0, 1]) for j in range(len(FEATS))]
            cors.sort(key=lambda x: -abs(x[1] if not np.isnan(x[1]) else 0))
            print('   score correlates with:', ', '.join(f'{f} {c:+.2f}' for f, c in cors[:8]))
